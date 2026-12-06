# The Studio Tool

Writes the upload text for an AI song or short film: **5 YouTube titles, a description and 10-15 hashtags**. You paste it into YouTube when you publish. It doesn't find or make videos.

![screenshot](docs/screenshot.png) <!-- TODO: add a screenshot -->

**Live demo:** https://studio.sarkaar.me

## Features
- Song or short film, optional mood, tone (cinematic / hype / emotional / chill) and language
- Titles with a live length counter (100 char limit), description with a 2-line hook, hashtag pills
- Copy buttons on every item, **Copy all**, **Regenerate**
- Optional: paste a YouTube link to use the video's title and author as context (oEmbed, youtube.com / youtu.be only)
- Optional: **Post to Discord** through a webhook (the button only appears if it's configured)
- **Demo mode**: no API key needed, it returns sample output so you can try it right away

## Run it
Needs Node 18 or newer. No `npm install`, there are no dependencies.

```bash
cp .env.example .env     # add your GEMINI_API_KEY (free at https://aistudio.google.com/apikey)
npm start                # http://localhost:3000
```

Leave the key empty and it starts in demo mode.

## Environment variables
| Name | Required | Default | What it does |
|---|---|---|---|
| `GEMINI_API_KEY` | no | empty (demo mode) | Google AI Studio key. Server-side only. |
| `GEMINI_MODEL` | no | `gemini-3.5-flash-lite` | Default model |
| `GEMINI_MODELS` | no | 3.5 flash, 3.5 flash-lite, 3.1 flash-lite, 3.6-3.8 flash | Comma list shown in the model dropdown. Only these can be requested. If the chosen one is busy, the next is tried. |
| `DISCORD_WEBHOOK_URL` | no | empty | Enables the Discord button |
| `PORT` | no | `3000` | HTTP port |
| `TRUST_PROXY` | no | empty | Set to `1` behind Caddy/nginx so rate limits use the real client IP |

## API
`POST /api/generate`
```json
{ "topic": "a lonely robot learns to dance", "type": "song", "tone": "emotional", "mood": "", "language": "English", "url": "" }
```
returns `{ "titles": [5], "description": "...", "hashtags": [10-15], "demo": false, "context": null }`.

Limits: topic 500 chars, mood 100, language 40, link 200. 10 requests per minute per IP.

## Deploy on an Azure VPS
```bash
git clone <your-repo-url> studio-tool && cd studio-tool
cp .env.example .env && nano .env            # set GEMINI_API_KEY, TRUST_PROXY=1
docker build -t studio-tool .
docker run -d --name studio-tool --restart unless-stopped \
  --env-file .env -p 127.0.0.1:3000:3000 studio-tool
```
Bind to localhost (`-p 127.0.0.1:3000:3000`) and set `TRUST_PROXY=1` in `.env` when a proxy sits in front. The live demo runs this way behind nginx with a Let's Encrypt cert (`certbot --nginx -d studio.sarkaar.me`), proxying to `127.0.0.1:3000`.

If the box has no proxy yet, the simplest way to get HTTPS is Caddy:
```
# /etc/caddy/Caddyfile
studio.yourdomain.com {
    reverse_proxy 127.0.0.1:3000
}
```
Open ports 80 and 443 in the VM's Azure Network Security Group. For a quick demo without a domain, publish with `-p 3000:3000` and open port 3000 in the NSG instead. Update with `git pull && docker build -t studio-tool . && docker rm -f studio-tool` and run the `docker run` line again.

## Files
`server.js` (API + static server), `public/index.html` (the whole UI), `Dockerfile`, `.env.example`.
