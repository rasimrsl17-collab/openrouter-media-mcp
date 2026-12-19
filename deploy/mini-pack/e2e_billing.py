"""End-to-end check of the Studio Mini pack on the live billing app, with a throwaway id (no real user).
Run: docker exec -i billing python - < e2e_billing.py <phase>   phases: setup | cap | cleanup
setup: fake $1 payment -> sync_paid -> LiteLLM customer (models, budget), tier, chat allowed/refused by model.
cap:   fake 2,000,001 input tokens in LibreChat transactions -> _mini_caps -> budget closed -> chat refused.
cleanup: removes everything made for the test id."""
import sys, os, time, datetime, requests
sys.path.insert(0, '/app')
import main
from bson import ObjectId

UID = '6b2600000000000000e2e001'  # not a real user
U = os.environ['LITELLM_URL']; H = {'Authorization': 'Bearer ' + os.environ['LITELLM_MASTER_KEY']}
phase = sys.argv[1] if len(sys.argv) > 1 else 'setup'
db = main.db

def info():
    r = requests.get(U + '/customer/info', params={'end_user_id': UID}, headers=H, timeout=30)
    if r.status_code != 200:
        return None
    j = r.json()
    return {'models': j.get('models'), 'max_budget': (j.get('litellm_budget_table') or {}).get('max_budget', j.get('max_budget')), 'spend': j.get('spend')}

def chat(model):
    r = requests.post(U + '/chat/completions', headers=H, timeout=120,
                      json={'model': model, 'user': UID, 'max_tokens': 30, 'messages': [{'role': 'user', 'content': 'Reply with one word: ok'}]})
    return r.status_code, (r.json().get('error') or {}).get('message', '')[:90] if r.status_code != 200 else 'answered'

if phase == 'setup':
    assert not db.users.find_one({'_id': ObjectId(UID)}), 'test id is a real user!'
    db.billing_payments.insert_one({'_id': 'e2e_mini_test_1', 'user_id': UID, 'credit': main.PLANS['1']['credit'], 'usd': 1, 't': time.time()})
    main.sync_paid(UID)
    print('customer', info())
    print('tier', main._tier_for(UID), '| models_for', main._models_for(UID))
    k = main.STUDIO_TIER_KEY
    r = requests.get('http://127.0.0.1:8000/billing/internal/studio-tier', params={'uid': UID}, headers={'X-Studio-Key': k}, timeout=20)
    print('studio-tier endpoint', r.status_code, r.json())
    print('chat Studio model', chat(main._mini_models()[0]))
    print('chat other model', chat('gpt-6-luna-pro'))
    print('customer after chat', info())
elif phase == 'cap':
    now = datetime.datetime.utcnow()
    db.transactions.insert_many([
        {'user': ObjectId(UID), 'tokenType': 'prompt', 'rawAmount': -2000001, 'model': 'e2e', 'context': 'e2e-test', 'createdAt': now},
        {'user': ObjectId(UID), 'tokenType': 'completion', 'rawAmount': -1000, 'model': 'e2e', 'context': 'e2e-test', 'createdAt': now}])
    main._mini_caps()
    p = db.billing_payments.find_one({'_id': 'e2e_mini_test_1'})
    print('payment', {k: p.get(k) for k in ('mini_used', 'mini_closed')})
    print('customer', info())
    print('chat after cap', chat(main._mini_models()[0]))
elif phase == 'cleanup':
    print('payments', db.billing_payments.delete_many({'user_id': UID}).deleted_count)
    print('transactions', db.transactions.delete_many({'user': ObjectId(UID), 'context': 'e2e-test'}).deleted_count)
    print('billing_users', db.billing_users.delete_many({'_id': UID}).deleted_count)
    print('litellm delete', requests.post(U + '/customer/delete', headers=H, json={'user_ids': [UID]}, timeout=30).status_code, 'now', info())
