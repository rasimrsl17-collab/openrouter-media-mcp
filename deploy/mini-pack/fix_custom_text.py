"""main.py already passes custom_text (terms text) to Stripe: put the Studio Mini note inside it (run in /root/billing)."""
import py_compile, shutil, time
p = 'main.py'; s = open(p, encoding='utf-8').read()
a = '        **({"custom_text": {"submit": {"message": MINI_NOTE}}} if p.get("mini") else {}),\n'
b = '        custom_text={"terms_of_service_acceptance": {'
c = '        custom_text={**({"submit": {"message": MINI_NOTE}} if p.get("mini") else {}), "terms_of_service_acceptance": {'
print(s.count(a), s.count(b))
assert s.count(a) == 1 and s.count(b) == 1
s = s.replace(a, '').replace(b, c)
open(p + '.new', 'w', encoding='utf-8').write(s); py_compile.compile(p + '.new', doraise=True)
shutil.copy2(p, p + '.bak-mini-ct-' + time.strftime('%H%M%S')); shutil.move(p + '.new', p); print('fixed')
