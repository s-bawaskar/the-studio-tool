# Reflection

I built option 2, the Idea machine, as a zero-dependency Node server with one static page. The server validates the input, rate-limits per IP, asks Gemini for strict JSON using a response schema, then checks the shape (5 titles under 100 characters, a description, 10-15 hashtags) before it sends anything to the browser. With no API key it falls back to a demo mode, so it can be tried without setup.

I pair-programmed it with Claude Code for the scaffolding and the UI, and tested every endpoint with curl, including bad input, a fake YouTube host and the rate limit. The AI key stays on the server and never reaches the browser.

Next I'd add saved history per project, a channel-voice setting so titles match a studio's style, thumbnail text ideas, and a title A/B tracker that learns which styles get clicks.
