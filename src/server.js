import { createApp } from './app.js';

const app = await createApp();
const port = Number(process.env.PORT) || 3000;
app.server.listen(port, () => console.log(`Krikbuzz Live on :${port} (LLM ${app.llm.enabled ? app.llm.model : 'off: template fallback'})`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.close().then(() => process.exit(0)));
