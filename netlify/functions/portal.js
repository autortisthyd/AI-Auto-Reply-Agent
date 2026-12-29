import { handleRequest } from '../../src/netlify.js';

export default handleRequest;
export const config = { path: ['/api/*', '/google/*', '/webhooks/*', '/call/*', '/health'] };
