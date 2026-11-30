// Entry point used by Playwright's webServer for the HTTP-level tests.
import { startMockServices } from './server.ts';

const port = Number(process.env.MOCK_PORT ?? 4010);
const { url } = await startMockServices(port, { turnstileHostname: process.env.MOCK_TURNSTILE_HOSTNAME ?? 'localhost' });
console.log(`mock services listening on ${url}`);
