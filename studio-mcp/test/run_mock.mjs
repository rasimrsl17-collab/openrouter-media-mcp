import { start } from '../../test/mock-openrouter.js';
await start(Number(process.argv[2] || 4777));
console.log('mock up');
