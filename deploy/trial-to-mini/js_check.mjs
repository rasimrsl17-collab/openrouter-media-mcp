// Syntax-check the inline scripts of a saved HTML page and list loops: node js_check.mjs page.html
import fs from 'node:fs';
import vm from 'node:vm';
const html = fs.readFileSync(process.argv[2], 'utf8');
const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*application\/ld\+json)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
let ok = 0;
scripts.forEach((s, i) => {
  try { new vm.Script(s); ok++; } catch (e) { console.log(`script ${i}: SYNTAX ERROR ${e.message}`); }
});
const loops = scripts.join('\n').match(/\b(while|for)\s*\(/g) || [];
console.log(`scripts ${scripts.length}, syntax ok ${ok}, loops ${loops.length}, timers ${(scripts.join('').match(/setInterval|setTimeout|requestAnimationFrame/g) || []).length}`);
