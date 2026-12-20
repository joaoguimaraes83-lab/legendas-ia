---
title: Legendas IA PT
emoji: 🎬
colorFrom: blue
colorTo: purple
sdk: docker
app_port: 7860
---

# Legendas IA PT

Addon Stremio/Nuvio: pega na legenda inglesa (OpenSubtitles v3 ou fonte configurável),
traduz para português europeu com Gemini em lotes de 40 linhas mantendo os tempos,
guarda em cache e serve o SRT português.

A chave Gemini lê-se só da variável de ambiente `GEMINI_API_KEY` no servidor.
Nunca vai em ficheiros, no GitHub nem no chat.

Endpoints: `/health` (estado), `/manifest.json` (instalar no Nuvio/Stremio),
`/subtitles/movie|series/<id>.json`, `/srt/movie|series/<id>.srt`.

## Caminho mais simples: Render (grátis)

1. Criar conta grátis em render.com (pode entrar com a conta GitHub).
2. O código tem de estar num repositório GitHub (pode ser privado):
   `server.js`, `package.json`, `render.yaml`, `Dockerfile`, `README.md`.
3. No Render: **New > Blueprint**, escolher o repositório. O `render.yaml`
   cria o serviço web grátis `legendas-ia` automaticamente.
4. Quando pedir a variável `GEMINI_API_KEY`, colar a chave Gemini aí no painel
   do Render (só aí). Nunca no código.
5. Esperar o deploy ficar verde e abrir `https://legendas-ia.onrender.com/health`
   (o nome pode variar). Deve responder `{"ok":true,...,"geminiConfigured":true}`.
6. No Nuvio/Stremio, instalar o addon com
   `https://<o-teu-servico>.onrender.com/manifest.json`.

Nota: no plano grátis o Render adormece após cerca de 15 minutos sem uso;
o primeiro pedido depois disso demora cerca de um minuto a acordar.
A cache de legendas traduzidas perde-se quando o serviço reinicia.

Alternativa sem Blueprint: **New > Web Service**, runtime Node, plano Free,
build command vazio, start command `npm start`, e adicionar `GEMINI_API_KEY`
em **Environment**.

## Alternativa: Hugging Face Spaces (grátis, Docker)

1. Criar conta grátis em huggingface.co.
2. **New Space**, nome `legendas-ia`, SDK **Docker**, hardware CPU basic (grátis).
3. Enviar para o repositório do Space: `Dockerfile`, `server.js`,
   `package.json` e este `README.md` (o bloco YAML no topo já declara
   `sdk: docker` e `app_port: 7860`).
4. No Space: **Settings > Variables and secrets > New secret**,
   nome `GEMINI_API_KEY`, colar a chave Gemini só aí.
5. Esperar a build terminar e abrir
   `https://<utilizador>-legendas-ia.hf.space/health`.
6. Instalar no Nuvio/Stremio com
   `https://<utilizador>-legendas-ia.hf.space/manifest.json`.

Nota: Spaces grátis também adormecem sem tráfego (cerca de 48 horas)
e a cache perde-se em reinícios.

## Testado localmente

- Chave Gemini ligada e tradução de teste OK (3 linhas, tempos intactos).
- Servidor arranca sem chave real: `/health` responde com
  `geminiConfigured:false` e `/manifest.json` responde na mesma.
  Sem chave, só a tradução em si falha.
