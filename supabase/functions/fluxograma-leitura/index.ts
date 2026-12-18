// =============================================================================
// fluxograma-leitura: leitura do Fluxograma pelo SEMAC, com login e permissão
// =============================================================================
// Desde 03/12/2026 o Fluxograma só deixa ler perfis, processos, notificações e
// documentos com login (fechar_acesso_anonimo.sql). O SEMAC lia tudo isso com a chave
// pública e parou de sincronizar.
//
// Esta função roda no Supabase do SEMAC. O navegador manda a consulta que quer fazer
// (tabela + filtros, no mesmo formato do supabase-js); a função:
//   1. confere o login do SEMAC (token do usuário);
//   2. descobre o cargo e, para fiscais, quais processos do Fluxograma são dele;
//   3. roda a consulta no Fluxograma com a chave secreta (que nunca vai para o navegador);
//   4. devolve só as linhas que aquela pessoa pode ver.
//
// Quem pode o quê:
//   - Fiscal de Posturas / Meio Ambiente: processos, documentos, notificações e autos dos
//     PRÓPRIOS processos; perfil próprio e dos co-assinantes completos, dos demais só id/nome.
//   - Secretário(a), Diretor(a) de MA, Gerente de Posturas, Administrativo(a) de Posturas
//     (Apuração de Dados): processos (todos) e perfis (só id/nome).
//   - Outros cargos: nada.
//
// Segredos (Edge Functions > Secrets): FLUXOGRAMA_SERVICE_ROLE_KEY (obrigatório) e
// FLUXOGRAMA_URL (opcional). SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY já vêm prontos.
// Publicar com verificação de JWT DESLIGADA (o login é conferido aqui dentro).
// =============================================================================

import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const SEMAC_URL = Deno.env.get('SUPABASE_URL') ?? '';
// Projetos com as chaves novas também trazem SUPABASE_SECRET_KEYS (JSON { nome: chave }).
function chaveSecretaDoSemac(): string {
    const antiga = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (antiga) return antiga;
    try {
        const novas = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
        return String(novas.default || Object.values(novas)[0] || '');
    } catch { return ''; }
}
const SEMAC_SERVICE_KEY = chaveSecretaDoSemac();
const FLUXO_URL = Deno.env.get('FLUXOGRAMA_URL') ?? 'https://mqjlbgbbvesyagwxqgox.supabase.co';
const FLUXO_KEY = Deno.env.get('FLUXOGRAMA_SERVICE_ROLE_KEY') ?? '';

const semac = createClient(SEMAC_URL, SEMAC_SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const fluxo = createClient(FLUXO_URL, FLUXO_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

type Op = { m: string; a: unknown[] };
type Linha = Record<string, unknown>;
type Erro = { message: string; code?: string; status?: number };

const TABELAS_FISCAL = ['processos', 'documentos', 'notificacoes', 'autos_infracao', 'profiles'];
const TABELAS_GESTAO = ['processos', 'profiles'];
const FILTROS = ['in', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is', 'or', 'order', 'limit', 'range'];
const COLUNAS_PERFIL = ['id', 'auth_id', 'nome', 'cpf', 'email'];
const COLUNA = /^[a-z_][a-z0-9_]*$/;

function resposta(corpo: unknown, status = 200) {
    return new Response(JSON.stringify(corpo), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

function semAcento(txt: string) {
    return (txt || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim();
}

// Mesmas regras de sincronizacao-cron.js (ehCargoFiscalSincronizavel) e
// apuracao-dados.js (cargoTemAcessoApuracaoDados).
function ehFiscal(role: string) {
    const r = semAcento(role);
    return r === 'fiscal' || r.includes('fiscal de postura') || r.includes('fiscal de meio ambiente');
}
function ehGestao(role: string) {
    const r = semAcento(role);
    return r.includes('secretari')
        || (r.includes('diretor') && r.includes('meio') && r.includes('ambiente'))
        || (r.includes('gerente') && r.includes('postura'))
        || ((r.includes('administrativ') || r.includes('administrador')) && r.includes('postura'))
        || r.includes('dev');
}

function formatarCpf(cpf: string) {
    return cpf.length === 11 ? cpf.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4') : cpf;
}

/** Lê todas as páginas (o Supabase devolve no máximo 1000 linhas por consulta). */
async function lerTudo(montar: () => any): Promise<Linha[]> {
    const todas: Linha[] = [];
    for (let de = 0; ; de += 1000) {
        const { data, error } = await montar().range(de, de + 999);
        if (error) throw new Error(error.message);
        todas.push(...(data || []));
        if (!data || data.length < 1000) break;
    }
    return todas;
}

// -----------------------------------------------------------------------------
// O que o fiscal pode ver (guardado por 2 minutos: a sincronização faz muitas chamadas)
// -----------------------------------------------------------------------------
type Acesso = { ids: Set<string>; processos: Set<string>; coassinantes: Set<string> };
const cacheAcesso = new Map<string, { quando: number; acesso: Acesso }>();

async function acessoDoFiscal(userId: string, email: string, perfil: { cpf?: string; email_real?: string }): Promise<Acesso> {
    const guardado = cacheAcesso.get(userId);
    if (guardado && Date.now() - guardado.quando < 120000) return guardado.acesso;

    // Perfil no Fluxograma: pelo CPF (com e sem máscara) ou pelo e-mail. O login do SEMAC
    // é "<cpf>@email.com", então o CPF também sai do e-mail.
    const cpfPerfil = String(perfil.cpf || '').replace(/\D/g, '');
    const cpfEmail = String(email || '').split('@')[0].replace(/\D/g, '');
    const cpf = cpfPerfil.length >= 11 ? cpfPerfil : (cpfEmail.length >= 11 ? cpfEmail : '');
    const condicoes: string[] = [];
    if (cpf) condicoes.push(`cpf.eq.${cpf}`, `cpf.eq.${formatarCpf(cpf)}`);
    for (const e of [email, perfil.email_real]) {
        if (e && /^[^\s,()]+@[^\s,()]+$/.test(e)) condicoes.push(`email.eq.${e}`);
    }

    const ids = new Set<string>();
    if (condicoes.length > 0) {
        const { data, error } = await fluxo.from('profiles').select('id, auth_id').or(condicoes.join(','));
        if (error) throw new Error(error.message);
        (data || []).forEach((p: Linha) => {
            if (p.id) ids.add(String(p.id));
            if (p.auth_id) ids.add(String(p.auth_id));
        });
    }

    const processos = new Set<string>();
    const coassinantes = new Set<string>();
    if (ids.size > 0) {
        const lista = [...ids];
        const [proprios, docs, autos] = await Promise.all([
            lerTudo(() => fluxo.from('processos').select('id, coassinante:dados->fiscal_contribuidor->>id').in('fiscal_id', lista)),
            lerTudo(() => fluxo.from('documentos').select('processo_id').in('usuario_id', lista)),
            lerTudo(() => fluxo.from('autos_infracao').select('processo_id').in('usuario_id', lista))
        ]);
        proprios.forEach(p => {
            processos.add(String(p.id));
            if (p.coassinante) coassinantes.add(String(p.coassinante));
        });
        [...docs, ...autos].forEach(d => { if (d.processo_id) processos.add(String(d.processo_id)); });
    }

    const acesso = { ids, processos, coassinantes };
    cacheAcesso.set(userId, { quando: Date.now(), acesso });
    return acesso;
}

// -----------------------------------------------------------------------------
// Validação da consulta pedida
// -----------------------------------------------------------------------------
function validarSelect(tabela: string, colunas: string): string | null {
    if (typeof colunas !== 'string' || colunas.length > 2000) return 'select inválido';
    // Sem "(": impede puxar outras tabelas por relacionamento (ex.: contribuintes).
    if (colunas.includes('(')) return 'select com relacionamento não é permitido';
    if (tabela === 'profiles') {
        const lista = colunas.split(',').map(c => c.trim());
        if (lista.some(c => !COLUNAS_PERFIL.includes(c))) return `profiles: só as colunas ${COLUNAS_PERFIL.join(', ')}`;
    }
    return null;
}

function validarOp(op: Op): string | null {
    if (!op || !FILTROS.includes(op.m) || !Array.isArray(op.a)) return `operação não permitida: ${op && op.m}`;
    const [col] = op.a;
    if (['in', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is', 'order'].includes(op.m)
        && (typeof col !== 'string' || !COLUNA.test(col))) return `coluna inválida em ${op.m}`;
    if (op.m === 'or' && typeof col !== 'string') return 'filtro or inválido';
    if (op.m === 'in' && (!Array.isArray(op.a[1]) || op.a[1].length > 1000)) return 'filtro in inválido';
    if ((op.m === 'limit' || op.m === 'range') && op.a.slice(0, op.m === 'limit' ? 1 : 2).some(n => typeof n !== 'number')) {
        return `${op.m} inválido`;
    }
    return null;
}

// Colunas extras pedidas só para conferir a permissão (retiradas antes de responder).
const COLUNAS_CONTROLE: Record<string, Record<string, string>> = {
    processos: { __ctl_id: 'id' },
    documentos: { __ctl_proc: 'processo_id', __ctl_usuario: 'usuario_id' },
    autos_infracao: { __ctl_proc: 'processo_id', __ctl_usuario: 'usuario_id' },
    notificacoes: { __ctl_proc: 'processo_id' },
    profiles: { __ctl_id: 'id', __ctl_auth: 'auth_id' }
};

function linhaPermitida(tabela: string, l: Linha, acesso: Acesso | null): boolean {
    if (!acesso) return true; // gestão: processos e perfis (perfis limitados a id/nome)
    const s = (v: unknown) => (v == null ? '' : String(v));
    switch (tabela) {
        case 'processos': return acesso.processos.has(s(l.__ctl_id));
        case 'notificacoes': return acesso.processos.has(s(l.__ctl_proc));
        case 'documentos':
        case 'autos_infracao': return acesso.processos.has(s(l.__ctl_proc)) || acesso.ids.has(s(l.__ctl_usuario));
        case 'profiles': return true; // linha sempre vai; CPF/e-mail de terceiros são apagados
        default: return false;
    }
}

// -----------------------------------------------------------------------------
Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    if (req.method !== 'POST') return resposta({ data: null, error: { message: 'Use POST' } }, 405);
    if (!FLUXO_KEY) {
        return resposta({ data: null, error: { message: 'Função sem configuração: falta o segredo FLUXOGRAMA_SERVICE_ROLE_KEY.' } }, 500);
    }
    if (!SEMAC_SERVICE_KEY) {
        return resposta({ data: null, error: { message: 'Função sem a chave secreta do próprio SEMAC (SUPABASE_SERVICE_ROLE_KEY / SUPABASE_SECRET_KEYS).' } }, 500);
    }

    // 1. Login do SEMAC
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: auth } = token ? await semac.auth.getUser(token) : { data: { user: null } };
    const user = auth?.user;
    if (!user) return resposta({ data: null, error: { message: 'Não autenticado no SEMAC', status: 401 } }, 401);

    // 2. Cargo
    const { data: perfil } = await semac.from('profiles').select('role, cpf, email_real').eq('id', user.id).maybeSingle();
    const role = perfil?.role || '';
    const fiscal = ehFiscal(role);
    const gestao = !fiscal && ehGestao(role);
    if (!fiscal && !gestao) {
        return resposta({ data: null, error: { message: `Cargo "${role}" não tem acesso ao Fluxograma`, status: 403 } }, 403);
    }

    // 3. Consulta pedida
    let corpo: { tabela?: string; ops?: Op[] };
    try { corpo = await req.json(); } catch { return resposta({ data: null, error: { message: 'JSON inválido' } }, 400); }
    const tabela = String(corpo.tabela || '');
    const ops = Array.isArray(corpo.ops) ? corpo.ops : [];
    if (!(fiscal ? TABELAS_FISCAL : TABELAS_GESTAO).includes(tabela)) {
        return resposta({ data: null, error: { message: `Tabela ${tabela} não permitida para o cargo "${role}"`, status: 403 } }, 403);
    }

    const selects = ops.filter(o => o && o.m === 'select');
    if (selects.length !== 1) return resposta({ data: null, error: { message: 'Informe exatamente um select' } }, 400);
    const colunas = String(selects[0].a[0] ?? '*');
    const erroSelect = validarSelect(tabela, colunas);
    if (erroSelect) return resposta({ data: null, error: { message: erroSelect } }, 400);
    if (gestao && tabela === 'profiles' && colunas.split(',').some(c => !['id', 'nome'].includes(c.trim()))) {
        return resposta({ data: null, error: { message: 'profiles: só id e nome para este cargo', status: 403 } }, 403);
    }

    const umaLinha = ops.find(o => o && (o.m === 'single' || o.m === 'maybeSingle'))?.m || null;
    const filtros = ops.filter(o => o && !['select', 'single', 'maybeSingle'].includes(o.m));
    for (const op of filtros) {
        const erro = validarOp(op);
        if (erro) return resposta({ data: null, error: { message: erro } }, 400);
    }

    try {
        const acesso = fiscal ? await acessoDoFiscal(user.id, user.email || '', perfil || {}) : null;

        // 4. Roda no Fluxograma, com as colunas de controle
        const controle = fiscal ? COLUNAS_CONTROLE[tabela] : {};
        const extras = Object.entries(controle).map(([alias, col]) => `${alias}:${col}`).join(', ');
        let q: any = fluxo.from(tabela).select(extras ? `${colunas}, ${extras}` : colunas);
        for (const op of filtros) q = q[op.m](...op.a);

        const { data, error } = await q;
        if (error) return resposta({ data: null, error: { message: error.message, code: error.code, status: 500 } as Erro });

        // 5. Só o que a pessoa pode ver
        let linhas: Linha[] = (data || []).filter((l: Linha) => linhaPermitida(tabela, l, acesso));
        if (tabela === 'profiles' && acesso) {
            linhas = linhas.map(l => {
                const id = String(l.__ctl_id ?? ''), authId = String(l.__ctl_auth ?? '');
                const proprio = acesso.ids.has(id) || acesso.ids.has(authId)
                    || acesso.coassinantes.has(id) || acesso.coassinantes.has(authId);
                return proprio ? l : { ...l, cpf: l.cpf === undefined ? undefined : null, email: l.email === undefined ? undefined : null };
            });
        }
        linhas = linhas.map(l => {
            const limpa: Linha = {};
            for (const [k, v] of Object.entries(l)) if (!k.startsWith('__ctl_') && v !== undefined) limpa[k] = v;
            return limpa;
        });

        // single/maybeSingle depois do filtro de permissão (mesmas mensagens do Supabase)
        if (umaLinha) {
            if (linhas.length > 1 || (umaLinha === 'single' && linhas.length === 0)) {
                return resposta({ data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' } });
            }
            return resposta({ data: linhas[0] ?? null, error: null });
        }
        return resposta({ data: linhas, error: null });
    } catch (e) {
        return resposta({ data: null, error: { message: String((e as Error)?.message || e), status: 500 } });
    }
});
