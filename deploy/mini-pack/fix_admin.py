"""studio-tier must not make an ADMIN a free customer (ensure_user would lock the admin to the free model).
Admins get "business" and no billing sync. Run in /root/billing, then rebuild billing."""
import py_compile, shutil, time
p = 'main.py'; s = open(p, encoding='utf-8').read()
a = "    try:  # fresh paid credit (new purchases, ended packs)\n        sync_paid(uid)\n"
b = ("    try:  # admins are never billing customers (the loop skips them too)\n"
     "        if (db.users.find_one({\"_id\": ObjectId(uid)}, {\"role\": 1}) or {}).get(\"role\") == \"ADMIN\":\n"
     "            return {\"tier\": \"business\"}\n"
     "    except Exception:\n"
     "        pass\n" + a)
print(s.count(a))
assert s.count(a) == 1 and 'admins are never billing customers' not in s
s = s.replace(a, b)
open(p + '.new', 'w', encoding='utf-8').write(s); py_compile.compile(p + '.new', doraise=True)
shutil.copy2(p, p + '.bak-admin-' + time.strftime('%H%M%S')); shutil.move(p + '.new', p); print('fixed')
