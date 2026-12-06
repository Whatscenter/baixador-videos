// Baixador de vídeos — função única do Supabase.
// Segredos (Supabase > Edge Functions > Secrets): SCRAPECREATORS_API_KEY e ZERNIO_API_KEY. Login: contas da tabela admins.
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SC = "https://api.scrapecreators.com";
const BUCKET = "baixador";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ---------------------------------------------------------------- utilidades
function achar(obj: any, nomes: string[], prof = 0): any {
  if (!obj || prof > 8) return undefined;
  if (Array.isArray(obj)) {
    for (const v of obj) { const r = achar(v, nomes, prof + 1); if (r !== undefined) return r; }
    return undefined;
  }
  if (typeof obj === "object") {
    for (const n of nomes) if (obj[n] !== undefined && obj[n] !== null && obj[n] !== "") return obj[n];
    for (const v of Object.values(obj)) if (v && typeof v === "object") {
      const r = achar(v, nomes, prof + 1); if (r !== undefined) return r;
    }
  }
  return undefined;
}

// acha a lista de posts dentro da resposta, seja qual for o formato
function acharItens(obj: any, prof = 0): any[] {
  if (!obj || prof > 6) return [];
  if (Array.isArray(obj)) {
    const ok = obj.filter((x) => x && typeof x === "object" && (x.code || x.shortcode || x.pk || x.media || x.node));
    if (ok.length) return obj;
    for (const v of obj) { const r = acharItens(v, prof + 1); if (r.length) return r; }
    return [];
  }
  if (typeof obj === "object") for (const v of Object.values(obj)) { const r = acharItens(v, prof + 1); if (r.length) return r; }
  return [];
}

function lerPost(item: any) {
  let m = item;
  for (let i = 0; i < 4 && m && !(m.code || m.shortcode); i++) m = m.media ?? m.node ?? m.data ?? m;
  m = m ?? {};
  const code = m.code ?? m.shortcode;
  const id = String(m.pk ?? m.id ?? code ?? "").split("_")[0];
  const video = m.video_url ?? m.video_versions?.[0]?.url ?? achar(m, ["video_url"]);
  const legenda = typeof m.caption === "string" ? m.caption
    : m.caption?.text ?? m.edge_media_to_caption?.edges?.[0]?.node?.text ?? "";
  const taken = m.taken_at ?? m.taken_at_timestamp;
  return {
    post_id: code ?? id,
    url: code ? `https://www.instagram.com/reel/${code}/` : null,
    autor: m.user?.username ?? m.owner?.username ?? null,
    legenda,
    views: m.play_count ?? m.ig_play_count ?? m.video_play_count ?? m.video_view_count ?? m.view_count ?? null,
    likes: m.like_count ?? m.edge_media_preview_like?.count ?? m.edge_liked_by?.count ?? null,
    publicado_em: taken ? new Date(Number(taken) * 1000).toISOString() : null,
    video_origem: video ?? null,
    thumb_origem: m.image_versions2?.candidates?.[0]?.url ?? m.display_uri ?? m.display_url ?? m.thumbnail_src ?? m.thumbnail_url ?? null,
  };
}

async function sc(caminho: string, params: Record<string, string>, trim = true) {
  const chave = Deno.env.get("SCRAPECREATORS_API_KEY");
  if (!chave) throw new Error("Falta o segredo SCRAPECREATORS_API_KEY no Supabase");
  const r = await fetch(`${SC}${caminho}?${new URLSearchParams(trim ? { ...params, trim: "true" } : params)}`, {
    headers: { "x-api-key": chave },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`ScrapeCreators ${r.status}: ${t.slice(0, 200)}`);
  return JSON.parse(t);
}

const ZB = "https://zernio.com/api/v1";
async function zernio(caminho: string, init: RequestInit = {}) {
  const chave = Deno.env.get("ZERNIO_API_KEY");
  if (!chave) throw new Error("Falta o segredo ZERNIO_API_KEY no Supabase (chave da conta do Zernio do Instagram)");
  const r = await fetch(`${ZB}${caminho}`, {
    ...init,
    headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`Zernio ${r.status}: ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : {};
}

// traduz o status do Zernio para o do app e guarda o link quando publicar
function lerStatusZernio(post: any) {
  const plat = post?.platforms?.[0] ?? {};
  const s = String(post?.status ?? plat.status ?? "");
  const ig_status = s === "published" ? "publicado"
    : ["failed", "partial", "cancelled"].includes(s) ? "falhou"
    : s === "scheduled" ? "agendado" : "publicando";
  return { ig_status, ig_link: plat.platformPostUrl ?? null, ig_erro: plat.errorMessage ?? null };
}

async function atualizarStatusIg(p: any) {
  if (!p.ig_post_id) return p;
  const r = await zernio(`/posts/${p.ig_post_id}`);
  const st = lerStatusZernio(r.post ?? r);
  const campos: any = { ...st };
  if (st.ig_status === "publicado") campos.postado = true;
  await sb.from("bx_posts").update(campos).eq("id", p.id);
  return { ...p, ...campos };
}

async function checarAgendados() {
  const { data } = await sb.from("bx_posts").select("id, ig_post_id").in("ig_status", ["agendado", "publicando"])
    .lt("ig_agendado_para", new Date().toISOString()).limit(10);
  let n = 0;
  for (const p of data ?? []) { try { await atualizarStatusIg(p); n++; } catch { /* tenta na próxima */ } }
  return n;
}

async function postarIg(id: unknown, conta: string, legendaIn: string, quando: Date) {
  const legenda = legendaIn.slice(0, 2200);
  if (!conta) throw new Error("escolha a conta do Instagram");
  if (isNaN(quando.getTime())) throw new Error("data de agendamento inválida");
  const { data: p } = await sb.from("bx_posts").select("*").eq("id", id).single();
  if (!p || p.status !== "baixado" || !p.arquivo) throw new Error("esse vídeo ainda não foi baixado");
  if (p.ig_status && p.ig_status !== "falhou") throw new Error("esse vídeo já foi enviado para o Instagram");
  const caminhos: string[] = p.tipo === "imagem" ? (p.midias ?? [p.arquivo]) : [p.arquivo];
  const mediaItems = [];
  for (const c of caminhos) {
    const { data: link } = await sb.storage.from(BUCKET).createSignedUrl(c, 7 * 86400);
    if (!link?.signedUrl) throw new Error("não consegui gerar o link da mídia");
    mediaItems.push({ type: p.tipo === "imagem" ? "image" : "video", url: link.signedUrl });
  }
  try {
    const r = await zernio("/posts", {
      method: "POST",
      headers: { "Idempotency-Key": `bx-${p.id}-${crypto.randomUUID()}` },
      body: JSON.stringify({
        content: legenda,
        mediaItems,
        platforms: [{ platform: "instagram", accountId: conta }],
        scheduledFor: quando.toISOString(),
        timezone: "America/Fortaleza",
      }),
    });
    const post = r.post ?? r;
    const st = lerStatusZernio(post);
    const campos = {
      ...st, ig_post_id: post._id ?? post.id ?? null, ig_conta: conta,
      ig_agendado_para: quando.toISOString(), ig_enviado_em: new Date().toISOString(),
      guardar: true, postado: st.ig_status === "publicado",
    };
    await sb.from("bx_posts").update(campos).eq("id", p.id);
    return { ...campos, legenda };
  } catch (e) {
    await sb.from("bx_posts").update({ ig_status: "falhou", ig_erro: String((e as Error).message).slice(0, 300) }).eq("id", p.id);
    throw e;
  }
}

// legenda no formato do perfil: os perfis de origem já usam o mesmo modelo (nome, gênero, duração, sinopse,
// hashtags); só trocamos qualquer @ pelo nosso. O modelo aceita {legenda} e {autor}.
function montarLegenda(modelo: string, p: any, meuArroba = "") {
  let original = String(p.legenda ?? "").trim();
  if (meuArroba) original = original.replace(/@[\w.]*[\w]/g, `@${meuArroba.replace(/^@/, "")}`);
  return (modelo || "{legenda}").replaceAll("{legenda}", original).replaceAll("{autor}", p.autor ?? "").trim();
}

// enche os horários livres de hoje (Fortaleza) com os vídeos de mais views que ainda não foram postados
async function agendarDia(cfg: any) {
  if (!cfg.auto_ativo || !cfg.ig_conta) return { pulado: "postagem automática desligada" };
  const agora = new Date();
  const hojeLocal = new Date(agora.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
  const inicio = new Date(`${hojeLocal}T00:00:00-03:00`), fim = new Date(inicio.getTime() + 86400_000);
  const { data: jaHoje } = await sb.from("bx_posts").select("ig_agendado_para").neq("ig_status", "falhou")
    .gte("ig_agendado_para", inicio.toISOString()).lt("ig_agendado_para", fim.toISOString());
  const ocupados = new Set((jaHoje ?? []).map((x) => new Date(x.ig_agendado_para).getTime()));
  const livres = (cfg.auto_horarios as string[])
    .map((h) => new Date(`${hojeLocal}T${h}:00-03:00`))
    .filter((d) => d.getTime() > agora.getTime() + 5 * 60_000 && !ocupados.has(d.getTime()));
  if (!livres.length) return { agendados: 0 };
  const { data: cands } = await sb.from("bx_posts").select("*").eq("status", "baixado").is("ig_status", null)
    .order("views", { ascending: false, nullsFirst: false }).order("criado_em", { ascending: false }).limit(livres.length);
  let agendados = 0; const erros: string[] = [];
  for (let i = 0; i < (cands ?? []).length; i++) {
    const p = cands![i];
    try { await postarIg(p.id, cfg.ig_conta, montarLegenda(cfg.modelo_legenda, p, cfg.ig_usuario ?? ""), livres[i]); agendados++; }
    catch (e) { erros.push(String((e as Error).message).slice(0, 120)); }
  }
  return { agendados, livres: livres.length, erros };
}

async function config() {
  const { data } = await sb.from("bx_config").select("*").eq("id", 1).single();
  return data!;
}

// ---------------------------------------------------------------- Instagram
// posts de imagem (foto única ou carrossel) que vêm no perfil
function lerImagens(perfil: any) {
  const edges = achar(perfil, ["edge_owner_to_timeline_media"])?.edges ?? [];
  return edges.map((e: any) => e.node ?? e).filter((n: any) => n && !n.is_video).map((n: any) => {
    const filhos = n.edge_sidecar_to_children?.edges?.map((c: any) => c.node).filter((c: any) => c && !c.is_video) ?? [];
    const urls = (filhos.length ? filhos.map((c: any) => c.display_url) : [n.display_url]).filter(Boolean).slice(0, 10);
    return {
      post_id: n.shortcode, url: n.shortcode ? `https://www.instagram.com/p/${n.shortcode}/` : null,
      legenda: n.edge_media_to_caption?.edges?.[0]?.node?.text ?? "",
      likes: n.edge_liked_by?.count ?? n.edge_media_preview_like?.count ?? null, views: null,
      publicado_em: n.taken_at_timestamp ? new Date(n.taken_at_timestamp * 1000).toISOString() : null,
      thumb_origem: urls[0] ?? null, midias_origem: urls, tipo: "imagem", video_origem: null,
    };
  }).filter((x: any) => x.post_id && x.midias_origem.length);
}

// itens do /v2/instagram/user/posts: media_type 1 = foto, 2 = vídeo, 8 = carrossel
function lerItemFeed(item: any) {
  const m = item?.media ?? item?.node ?? item;
  const tipoMidia = Number(m?.media_type ?? 0);
  if (tipoMidia === 2 || m?.video_versions?.length) {
    const r = lerPost(m);
    return r.video_origem ? { ...r, tipo: "reel" } : null;
  }
  const filhos = m?.carousel_media ?? [];
  if (filhos.some((c: any) => Number(c.media_type) === 2)) return null; // carrossel com vídeo: pula
  const urls = (filhos.length ? filhos : [m]).map((c: any) => c.image_versions2?.candidates?.[0]?.url ?? c.display_url).filter(Boolean).slice(0, 10);
  if (!urls.length || !m?.code) return null;
  const taken = m.taken_at ?? m.taken_at_timestamp;
  return {
    post_id: m.code, url: `https://www.instagram.com/p/${m.code}/`,
    legenda: typeof m.caption === "string" ? m.caption : m.caption?.text ?? "",
    likes: m.like_count ?? null, views: null, autor: m.user?.username ?? null,
    publicado_em: taken ? new Date(Number(taken) * 1000).toISOString() : null,
    thumb_origem: urls[0], midias_origem: urls, tipo: "imagem", video_origem: null,
  };
}

// conteúdo mais antigo: segue a paginação do perfil a partir de onde parou (1 crédito por página)
async function buscarAntigos(p: any, paginas = 1) {
  if (p.cursor_antigo === "FIM") return { usuario: p.usuario, vistos: 0, novos: 0, fim: true };
  let cursor = p.cursor_antigo ?? "";
  let novos = 0, vistos = 0, fim = false;
  for (let i = 0; i < paginas; i++) {
    const params: Record<string, string> = { handle: p.usuario };
    if (cursor) params.next_max_id = cursor;
    const r = await sc("/v2/instagram/user/posts", params, false);
    const itens = r.items ?? r.data?.items ?? acharItens(r);
    const linhas = itens.map(lerItemFeed).filter(Boolean)
      .map((x: any) => ({ ...x, autor: x.autor ?? p.usuario, perfil_id: p.id, plataforma: "instagram" }));
    vistos += itens.length;
    if (linhas.length) {
      const { data } = await sb.from("bx_posts").upsert(linhas, { onConflict: "plataforma,post_id", ignoreDuplicates: true }).select("id");
      novos += data?.length ?? 0;
    }
    cursor = r.next_max_id ?? r.data?.next_max_id ?? "";
    if (!cursor || r.more_available === false) { fim = true; break; }
  }
  await sb.from("bx_perfis").update({ cursor_antigo: fim ? "FIM" : cursor }).eq("id", p.id);
  return { usuario: p.usuario, vistos, novos, fim };
}

async function checarPerfil(p: any, cfg: any) {
  try {
    let uid = p.user_id;
    // o perfil traz os 12 últimos posts (usamos as imagens) e o id do usuário
    const perfil = await sc("/v1/instagram/profile", { handle: p.usuario }, false);
    if (!uid) {
      uid = String(achar(perfil, ["id", "pk", "user_id"]) ?? "");
      if (!uid) throw new Error("não achei esse @ no Instagram");
      await sb.from("bx_perfis").update({ user_id: uid }).eq("id", p.id);
    }
    const imagens = lerImagens(perfil);
    const dados = await sc("/v1/instagram/user/reels", { user_id: uid }, false);
    const itens = acharItens(dados);
    await sb.from("bx_config").update({ debug: { quando: new Date(), perfil: p.usuario, chaves: Object.keys(dados ?? {}), campos: Object.keys(itens[0] ?? {}), exemplo: JSON.stringify(itens[0] ?? dados).slice(0, 3000) } }).eq("id", 1);

    const posts = itens.map(lerPost).filter((x) => x.post_id && x.video_origem).map((x) => ({ ...x, tipo: "reel" }));
    // na primeira checagem, só os mais recentes; depois, tudo que for novo
    const lista = [...(p.ultima_checagem ? posts : posts.slice(0, cfg.max_por_perfil)), ...imagens];
    const linhas = lista.map((x) => ({ ...x, autor: x.autor ?? p.usuario, perfil_id: p.id, plataforma: "instagram" }));
    let novos = 0;
    if (linhas.length) {
      const { data } = await sb.from("bx_posts").upsert(linhas, { onConflict: "plataforma,post_id", ignoreDuplicates: true }).select("id");
      novos = data?.length ?? 0;
    }
    await sb.from("bx_perfis").update({ ultima_checagem: new Date().toISOString(), ultimo_erro: null }).eq("id", p.id);
    return { usuario: p.usuario, encontrados: posts.length, imagens: imagens.length, novos };
  } catch (e) {
    await sb.from("bx_perfis").update({ ultima_checagem: new Date().toISOString(), ultimo_erro: String(e).slice(0, 300) }).eq("id", p.id);
    return { usuario: p.usuario, erro: String(e) };
  }
}

async function postPorLink(url: string) {
  if (/kwai|kw\.ai/i.test(url)) return await kwaiPorLink(url);
  if (!/instagram\.com/i.test(url)) throw new Error("por enquanto: links do Instagram ou do Kwai");
  const dados = await sc("/v1/instagram/post", { url }, false);
  const item = achar(dados, ["xdt_shortcode_media", "shortcode_media", "media"]) ?? dados?.data ?? dados;
  const x = lerPost(item);
  if (!x.video_origem) throw new Error("esse post não tem vídeo");
  const linha = { ...x, url, plataforma: "instagram" };
  const { data, error } = await sb.from("bx_posts").upsert(linha, { onConflict: "plataforma,post_id" }).select("id").single();
  if (error) throw error;
  return data.id;
}

// ---------------------------------------------------------------- Kwai (por link)
async function kwaiPorLink(url: string) {
  const r = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "pt-BR,pt;q=0.9" }, redirect: "follow" });
  const final = r.url;
  const t = (await r.text()).replaceAll("\\u002F", "/").replaceAll("\\/", "/").replaceAll("&amp;", "&");
  const cands: string[] = [];
  for (const m of t.matchAll(/<meta[^>]+(?:property|name)="og:video(?::secure_url|:url)?"[^>]+content="([^"]+)"/g)) cands.push(m[1]);
  for (const k of ["srcNoMark", "mainMvUrls", "main_mv_urls", "photoUrl", "videoUrl", "playUrl", "contentUrl"]) {
    const re = new RegExp(`"${k}"\\s*:\\s*(?:\\[\\s*\\{[^\\]]*?"url"\\s*:\\s*)?"(https?://[^"]+)"`, "g");
    for (const m of t.matchAll(re)) cands.push(m[1]);
  }
  for (const m of t.matchAll(/https?:\/\/[^\s"'<>]+?\.mp4[^\s"'<>]*/g)) cands.push(m[0]);
  const lista = [...new Set(cands)].sort((a, b) => Number(!/nomark/i.test(a)) - Number(!/nomark/i.test(b)));
  if (!lista.length) throw new Error("não achei o vídeo na página do Kwai");
  const titulo = t.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/)?.[1] ?? "";
  const desc = t.match(/<meta[^>]+(?:property="og:description"|name="description")[^>]+content="([^"]*)"/)?.[1] ?? "";
  const thumb = t.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/)?.[1] ?? null;
  const pid = final.match(/\/video\/(\d+)/)?.[1] ?? final.match(/photoId=(\d+)/)?.[1] ?? crypto.randomUUID();
  const autor = final.match(/@([\w.\-]+)/)?.[1] ?? null;
  const linha = { plataforma: "kwai", post_id: pid, url: final, autor, legenda: desc || titulo, video_origem: lista[0], thumb_origem: thumb };
  const { data, error } = await sb.from("bx_posts").upsert(linha, { onConflict: "plataforma,post_id" }).select("id").single();
  if (error) throw error;
  return data.id;
}

// ---------------------------------------------------------------- downloads
async function baixarArquivo(url: string, referer?: string) {
  const r = await fetch(url, { headers: { "User-Agent": UA, ...(referer ? { Referer: referer } : {}) } });
  if (!r.ok) throw new Error(`download ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

async function processarUm(p: any) {
  try {
    const pasta = `${p.plataforma}/${(p.autor ?? "link").replace(/[^\w.\-]/g, "")}`;
    if (p.tipo === "imagem") {
      const midias: string[] = [];
      const urls: string[] = p.midias_origem ?? [];
      for (let i = 0; i < urls.length; i++) {
        const img = await baixarArquivo(urls[i]);
        if (img.length < 5_000) throw new Error("imagem veio vazia");
        const caminho = `${pasta}/${p.post_id}_${i + 1}.jpg`;
        const up = await sb.storage.from(BUCKET).upload(caminho, img, { contentType: "image/jpeg", upsert: true });
        if (up.error) throw up.error;
        midias.push(caminho);
      }
      if (!midias.length) throw new Error("post sem imagem");
      await sb.from("bx_posts").update({ status: "baixado", midias, arquivo: midias[0], thumb: midias[0], erro: null }).eq("id", p.id);
      return true;
    }
    const video = await baixarArquivo(p.video_origem, p.url ?? undefined);
    if (video.length < 30_000) throw new Error("arquivo de vídeo veio vazio");
    const arquivo = `${pasta}/${p.post_id}.mp4`;
    const up = await sb.storage.from(BUCKET).upload(arquivo, video, { contentType: "video/mp4", upsert: true });
    if (up.error) throw up.error;
    let thumb = null;
    if (p.thumb_origem) {
      try {
        const img = await baixarArquivo(p.thumb_origem);
        thumb = `${pasta}/${p.post_id}.jpg`;
        await sb.storage.from(BUCKET).upload(thumb, img, { contentType: "image/jpeg", upsert: true });
      } catch { thumb = null; }
    }
    await sb.from("bx_posts").update({ status: "baixado", arquivo, thumb, erro: null }).eq("id", p.id);
    return true;
  } catch (e) {
    await sb.from("bx_posts").update({
      status: p.tentativas + 1 >= 3 ? "erro" : "pendente", tentativas: p.tentativas + 1, erro: String(e).slice(0, 300),
    }).eq("id", p.id);
    return false;
  }
}

async function processar(limite = 3) {
  const { data } = await sb.from("bx_posts").select("*").eq("status", "pendente").lt("tentativas", 3)
    .order("criado_em", { ascending: true }).limit(limite);
  let baixados = 0;
  for (const p of data ?? []) if (await processarUm(p)) baixados++;
  return { processados: data?.length ?? 0, baixados };
}

async function limpar(cfg: any) {
  const corte = new Date(Date.now() - cfg.dias_guardar * 86400_000).toISOString();
  const corte2 = new Date(Date.now() - 2 * 86400_000).toISOString();
  const { data: velhos } = await sb.from("bx_posts").select("id, arquivo, thumb, midias").eq("status", "baixado").eq("guardar", false)
    .is("ig_status", null).lt("criado_em", corte).limit(100);
  const { data: postados } = await sb.from("bx_posts").select("id, arquivo, thumb, midias").eq("status", "baixado")
    .in("ig_status", ["publicado", "falhou"]).lt("ig_agendado_para", corte2).limit(100);
  const data = [...(velhos ?? []), ...(postados ?? [])];
  const { data: emUso } = await sb.from("bx_posts").select("id").in("ig_status", ["agendado", "publicando"]);
  const reservados = new Set((emUso ?? []).map((x) => x.id));
  const lista = (data ?? []).filter((p) => !reservados.has(p.id));
  for (const p of lista) await apagar(p);
  return lista.length;
}

async function apagar(p: any) {
  const arqs = [...new Set([p.arquivo, p.thumb, ...(p.midias ?? [])].filter(Boolean))];
  if (arqs.length) await sb.storage.from(BUCKET).remove(arqs);
  await sb.from("bx_posts").update({ status: "apagado", arquivo: null, thumb: null }).eq("id", p.id);
}

async function assinar(caminho: string | null, baixar?: string) {
  if (!caminho) return null;
  const { data } = await sb.storage.from(BUCKET).createSignedUrl(caminho, 3600, baixar ? { download: baixar } : undefined);
  return data?.signedUrl ?? null;
}

// ---------------------------------------------------------------- rotas
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let corpo: any = {};
  try { corpo = await req.json(); } catch { /* vazio */ }
  const acao = corpo.acao as string;
  const cfg = await config();

  // rotinas automáticas (pg_cron)
  if (acao?.startsWith("cron_")) {
    if (corpo.secret !== cfg.cron_secret) return json({ erro: "não autorizado" }, 401);
    try {
      if (acao === "cron_checar") {
        const { data: perfis } = await sb.from("bx_perfis").select("*").eq("ativo", true);
        const res = [];
        for (const p of perfis ?? []) res.push(await checarPerfil(p, cfg));
        return json({ ok: true, res });
      }
      if (acao === "cron_processar") return json({ ok: true, ...(await processar(6)), limpos: await limpar(cfg), ig: await checarAgendados().catch(() => 0) });
      if (acao === "cron_agendar") return json({ ok: true, ...(await agendarDia(cfg)) });
      // prévia do que a rotina agendaria hoje, sem postar nada
      if (acao === "cron_previa") {
        const { data: cands } = await sb.from("bx_posts").select("id, autor, views, legenda").eq("status", "baixado").is("ig_status", null)
          .order("views", { ascending: false, nullsFirst: false }).limit(7);
        return json({ ativo: cfg.auto_ativo, conta: cfg.ig_usuario, horarios: cfg.auto_horarios,
          videos: (cands ?? []).map((p) => ({ id: p.id, autor: p.autor, views: p.views, legenda: montarLegenda(cfg.modelo_legenda, p, cfg.ig_usuario ?? "") })) });
      }
      // diagnóstico (só com o segredo da rotina): contas do Zernio e últimas legendas de um @
      // rotina diária do Claude: lista o que dá para postar e o que já está agendado
      if (acao === "cron_candidatos") {
        const { data: cands } = await sb.from("bx_posts").select("id, tipo, autor, url, views, likes, publicado_em, legenda")
          .eq("status", "baixado").is("ig_status", null).order("publicado_em", { ascending: false }).limit(60);
        const { data: agend } = await sb.from("bx_posts").select("id, tipo, autor, legenda, ig_agendado_para, ig_status")
          .in("ig_status", ["agendado", "publicando"]).order("ig_agendado_para");
        const { data: pend } = await sb.from("bx_posts").select("id").eq("status", "pendente");
        const { data: recentes } = await sb.from("bx_posts").select("legenda, ig_agendado_para").in("ig_status", ["publicado", "agendado", "publicando"])
          .gte("ig_agendado_para", new Date(Date.now() - 4 * 86400_000).toISOString());
        return json({ conta: cfg.ig_usuario, horarios_reel: cfg.auto_horarios, horarios_imagem: cfg.img_horarios, modelo: cfg.modelo_exemplo,
          candidatos: cands ?? [], agendados: agend ?? [], ja_postados_4_dias: (recentes ?? []).map((r) => String(r.legenda ?? "").split("\n").find((l) => /Nome d[oa]/.test(l)) ?? ""),
          baixando: pend?.length ?? 0 });
      }
      // rotina diária do Claude: agenda um vídeo com a legenda já escrita no formato do perfil
      if (acao === "cron_postar") {
        const quando = new Date(String(corpo.quando ?? ""));
        if (quando.getTime() < Date.now() + 2 * 60_000) return json({ erro: "horário já passou" }, 400);
        const r = await postarIg(corpo.id, cfg.ig_conta ?? "", String(corpo.legenda ?? ""), quando);
        return json({ ok: true, id: corpo.id, ...r });
      }
      if (acao === "cron_buscar_antigos") {
        const { data: perfis } = await sb.from("bx_perfis").select("*").eq("ativo", true);
        const alvo = (perfis ?? []).filter((x) => !corpo.usuario || x.usuario === corpo.usuario);
        const res = [];
        for (const p of alvo) { try { res.push(await buscarAntigos(p, Math.min(Number(corpo.paginas ?? 1), 3))); } catch (e) { res.push({ usuario: p.usuario, erro: String(e) }); } }
        return json({ ok: true, res });
      }
      if (acao === "cron_ig_contas") {
        const r = await zernio("/accounts?platform=instagram");
        return json({ contas: (r.accounts ?? []).map((x: any) => ({ id: x._id, usuario: x.username, ativo: x.isActive })) });
      }
      if (acao === "cron_ultimas_legendas") {
        const perfil = await sc("/v1/instagram/profile", { handle: String(corpo.usuario ?? "") }, false);
        const edges = achar(perfil, ["edge_owner_to_timeline_media"])?.edges ?? [];
        const legendas = edges.slice(0, 5).map((e: any) => ({
          code: e.node?.shortcode, video: !!e.node?.is_video,
          legenda: e.node?.edge_media_to_caption?.edges?.[0]?.node?.text ?? "",
        }));
        return json({ legendas, chaves: Object.keys(perfil?.data?.user ?? perfil ?? {}).slice(0, 40) });
      }
    } catch (e) {
      return json({ erro: String((e as Error)?.message ?? e) }, 500);
    }
    return json({ erro: "ação desconhecida" }, 400);
  }

  // app: só contas do Supabase que estão na tabela admins
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: quem } = token ? await sb.auth.getUser(token) : { data: { user: null } };
  if (!quem?.user) return json({ erro: "faça login de novo" }, 401);
  const { data: adm } = await sb.from("admins").select("user_id").eq("user_id", quem.user.id).maybeSingle();
  if (!adm) return json({ erro: "essa conta não é admin" }, 403);

  try {
    switch (acao) {
      case "entrar": return json({ ok: true });
      case "listar": {
        const { data: perfis } = await sb.from("bx_perfis").select("*").order("usuario");
        const { data: posts } = await sb.from("bx_posts").select("*").neq("status", "apagado")
          .order("criado_em", { ascending: false }).limit(150);
        const comLinks = await Promise.all((posts ?? []).map(async (p) => ({
          ...p,
          midias_urls: p.tipo === "imagem" ? await Promise.all((p.midias ?? []).map((m: string) => assinar(m))) : null,
          thumb_url: (await assinar(p.thumb)) ?? p.thumb_origem ?? null,
          video_url: p.tipo === "imagem" ? null : await assinar(p.arquivo),
          baixar_url: await assinar(p.arquivo, `${p.autor ?? "video"}_${p.post_id}.${p.tipo === "imagem" ? "jpg" : "mp4"}`),
        })));
        const { data: uso } = await sb.rpc("bx_uso");
        return json({ perfis, posts: comLinks, uso_bytes: uso ?? 0, dias_guardar: cfg.dias_guardar,
          auto: { ativo: cfg.auto_ativo, horarios: cfg.auto_horarios, ig_conta: cfg.ig_conta, ig_usuario: cfg.ig_usuario, modelo_legenda: cfg.modelo_legenda } });
      }
      case "add_perfil": {
        const usuario = String(corpo.usuario ?? "").trim().replace(/^@/, "").replace(/.*instagram\.com\//, "").replace(/[/?].*$/, "").toLowerCase();
        if (!/^[\w.]{1,30}$/.test(usuario)) return json({ erro: "@ inválido" }, 400);
        const { data, error } = await sb.from("bx_perfis").upsert({ usuario, plataforma: "instagram", ativo: true }, { onConflict: "plataforma,usuario" }).select("*").single();
        if (error) throw error;
        const res = await checarPerfil(data, cfg);
        const proc = await processar(2);
        return json({ ok: true, res, proc });
      }
      case "del_perfil": {
        await sb.from("bx_perfis").delete().eq("id", corpo.id);
        return json({ ok: true });
      }
      case "pausar_perfil": {
        await sb.from("bx_perfis").update({ ativo: !!corpo.ativo }).eq("id", corpo.id);
        return json({ ok: true });
      }
      case "checar_agora": {
        let q = sb.from("bx_perfis").select("*").eq("ativo", true);
        if (corpo.id) q = sb.from("bx_perfis").select("*").eq("id", corpo.id);
        const { data: perfis } = await q;
        const res = [];
        for (const p of perfis ?? []) res.push(await checarPerfil(p, cfg));
        return json({ ok: true, res, proc: await processar(2) });
      }
      case "link": {
        const id = await postPorLink(String(corpo.url ?? "").trim());
        const { data: p } = await sb.from("bx_posts").select("*").eq("id", id).single();
        if (p.status !== "baixado") { await sb.from("bx_posts").update({ status: "pendente", tentativas: 0 }).eq("id", id); await processarUm({ ...p, tentativas: 0 }); }
        const { data: depois } = await sb.from("bx_posts").select("status, erro").eq("id", id).single();
        return json({ ok: depois?.status === "baixado", ...depois });
      }
      case "processar": return json({ ok: true, ...(await processar(3)) });
      case "marcar": {
        const campos: any = {};
        if ("guardar" in corpo) campos.guardar = !!corpo.guardar;
        if ("postado" in corpo) campos.postado = !!corpo.postado;
        await sb.from("bx_posts").update(campos).eq("id", corpo.id);
        return json({ ok: true });
      }
      case "tentar_de_novo": {
        const { data: p } = await sb.from("bx_posts").update({ status: "pendente", tentativas: 0, erro: null })
          .eq("id", corpo.id).select("*").single();
        const baixou = p ? await processarUm(p) : false;
        return json({ ok: baixou });
      }
      case "apagar": {
        const { data: p } = await sb.from("bx_posts").select("id, arquivo, thumb, midias").eq("id", corpo.id).single();
        if (p) await apagar(p);
        return json({ ok: true });
      }
      case "ig_contas": {
        const r = await zernio("/accounts?platform=instagram");
        const lista = (r.accounts ?? r.data ?? []).filter((a: any) => a.platform === "instagram" && a.isActive !== false);
        return json({ contas: lista.map((a: any) => ({ id: a._id ?? a.id, usuario: a.username ?? a.displayName })) });
      }
      case "postar_ig": {
        const r = await postarIg(corpo.id, String(corpo.conta_id ?? ""), String(corpo.legenda ?? ""),
          corpo.agendar_em ? new Date(`${String(corpo.agendar_em).slice(0, 16)}:00-03:00`) : new Date(Date.now() + 2 * 60_000));
        return json({ ok: true, ...r });
      }
      case "ig_status": {
        const { data: p } = await sb.from("bx_posts").select("*").eq("id", corpo.id).single();
        if (!p?.ig_post_id) return json({ erro: "esse vídeo não foi enviado ao Instagram" }, 400);
        const atual = await atualizarStatusIg(p);
        return json({ ok: true, ig_status: atual.ig_status, ig_link: atual.ig_link, ig_erro: atual.ig_erro });
      }
      case "auto_config": {
        const campos: any = {};
        if ("auto_ativo" in corpo) campos.auto_ativo = !!corpo.auto_ativo;
        if ("ig_conta" in corpo) campos.ig_conta = String(corpo.ig_conta || "") || null;
        if ("ig_usuario" in corpo) campos.ig_usuario = String(corpo.ig_usuario || "").replace(/^@/, "") || null;
        if ("modelo_legenda" in corpo) campos.modelo_legenda = String(corpo.modelo_legenda || "{legenda}").slice(0, 2200);
        if (Array.isArray(corpo.auto_horarios)) campos.auto_horarios = corpo.auto_horarios.filter((x: string) => /^\d{2}:\d{2}$/.test(x)).slice(0, 12);
        if (Object.keys(campos).length) await sb.from("bx_config").update(campos).eq("id", 1);
        const { data } = await sb.from("bx_config").select("auto_ativo, auto_horarios, ig_conta, ig_usuario, modelo_legenda").eq("id", 1).single();
        return json({ ok: true, ...data });
      }
      case "agendar_agora": return json({ ok: true, ...(await agendarDia(await config())) });
      case "previa_legenda": {
        const { data: p } = await sb.from("bx_posts").select("legenda, autor").eq("id", corpo.id).single();
        return json({ legenda: montarLegenda(String(corpo.modelo ?? cfg.modelo_legenda), p ?? {}, cfg.ig_usuario ?? "") });
      }
      case "buscar_antigos": {
        const { data: perfis } = await sb.from("bx_perfis").select("*").eq("ativo", true);
        const res = [];
        for (const p of perfis ?? []) { try { res.push(await buscarAntigos(p, 1)); } catch (e) { res.push({ usuario: p.usuario, erro: String(e) }); } }
        return json({ ok: true, res });
      }
      case "debug": return json({ debug: cfg.debug });
      default: return json({ erro: "ação desconhecida" }, 400);
    }
  } catch (e) {
    return json({ erro: String((e as Error)?.message ?? e) }, 500);
  }
});
