import { upkeep } from '../../src/netlify.js';

export default upkeep;
export const config = { schedule: '*/10 * * * *' };
