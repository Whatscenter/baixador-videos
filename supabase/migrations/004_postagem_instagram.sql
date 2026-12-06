-- Postagem direta no Instagram via Zernio (conta do Zernio do projeto de filmes; chave em ZERNIO_API_KEY)
alter table public.bx_posts
  add column if not exists ig_status text,          -- agendado | publicando | publicado | falhou
  add column if not exists ig_post_id text,         -- _id do post no Zernio
  add column if not exists ig_conta text,           -- _id da conta do Instagram no Zernio
  add column if not exists ig_agendado_para timestamptz,
  add column if not exists ig_link text,            -- link do Reel publicado
  add column if not exists ig_erro text,
  add column if not exists ig_enviado_em timestamptz;
create index if not exists bx_posts_ig_status_idx on public.bx_posts (ig_status);

-- Postagem automática: até N vídeos por dia nos horários abaixo (horário de Fortaleza)
alter table public.bx_config
  add column if not exists auto_ativo boolean not null default false,
  add column if not exists auto_horarios text[] not null default '{09:00,11:00,13:00,15:00,17:00,19:00,21:00}',
  add column if not exists ig_conta text,
  add column if not exists modelo_legenda text not null default '{legenda}';
alter table public.bx_config add column if not exists ig_usuario text;  -- @ do perfil que posta (troca o @ de origem na legenda)
alter table public.bx_config add column if not exists modelo_exemplo text;  -- última legenda do perfil, usada como modelo pela rotina diária
-- 8 horários do dia, 12 reels por perfil na fila; varredura às 04:13 (Fortaleza) para estar tudo baixado antes das 06:45
update public.bx_config set max_por_perfil = 12, auto_horarios = '{06:45,09:43,11:57,13:57,15:25,17:49,20:33,22:43}' where id = 1;
select cron.alter_job((select jobid from cron.job where jobname = 'baixador-checar'), schedule := '13 7 * * *');

-- Imagens (foto/carrossel) e horários das imagens
alter table public.bx_posts
  add column if not exists tipo text not null default 'reel',   -- reel | imagem
  add column if not exists midias text[],                         -- caminhos das imagens no storage
  add column if not exists midias_origem text[];
alter table public.bx_config
  add column if not exists img_horarios text[] not null default '{05:20,08:14,10:50,12:57,16:37,19:11,21:38}';
alter table public.bx_perfis add column if not exists cursor_antigo text;  -- onde parou a busca de conteúdo antigo (/v2/instagram/user/posts)
