import { start, startLitellm, customers } from '../../test/mock-openrouter.js';
await start(Number(process.argv[2] || 4777));
for (const id of ['user-1', 'load-user-0', 'load-user-1', 'load-user-2', 'load-user-3', 'load-user-4', 'watcher'])
  customers.set(id, { spend: 0, max_budget: 10 });
customers.set('user-free', { spend: 0, max_budget: 0.0012, models: ['gemma'] });
await startLitellm(Number(process.argv[3] || 4778));
console.log('mock up');
