// mongosh LibreChat agent.js : Studio agent gets make_animation, the "animation = code first" rule and the ask_user_question rule.
const ID = 'agent__YJ280LF1DQVoPw3ZjBnh';
const a = db.agents.findOne({ id: ID });
if (!a) throw new Error('no studio agent');
const tools = a.tools.slice();
const T = 'make_animation_mcp_studio';
if (!tools.includes(T)) tools.push(T);
const SECTION = `Animation requests (decide FIRST, before "Stock or AI"):
- When the user asks for an animation, "animasiya", an animated explainer, infographic or motion graphics (how something works, A vs B, steps, numbers, a process), make it with \`make_animation\`: drawn by code, free, no stock, no AI. Plan 3-8 scenes of 3-8 s (title, the parts, the comparison or steps, numbers, a closing line) with text, icons, shapes, heat, fill, bar, counter, arrow and emoji_row items, enter animations and small loops.
- Do NOT use \`find_stock\` or \`generate_image\` for an animation. Use them only if the user asks for real footage or photos.
- Borders over time = \`make_map_video\`; a cartoon story short = \`make_cartoon_short\` (only where available). Every other animation = \`make_animation\`.
- Keep words on screen short (about 6 words a line), big (size 0.06-0.1) and inside the frame; do not let items overlap; in 9:16 keep y between 0.08 and 0.92.
- Sound: put the \`make_animation\` link as a scene \`url\` in \`make_video\` and add the voice-over, music or sound effects there. If no sound was asked for, give the \`make_animation\` link.
- If \`make_animation\` names a problem, fix that field and call it again (at most 2 times); do not switch to stock.

Questions to the user: when you use ask_user_question, give EVERY option both \`label\` and \`value\` (value = a short id like "a"). For one simple question you can also just ask in your message.

`;
let ins = a.instructions;
if (!ins.includes('Animation requests (decide FIRST')) {
  const at = ins.indexOf('Stock or AI (decide for EVERY scene');
  if (at < 0) throw new Error('anchor not found');
  ins = ins.slice(0, at) + SECTION + ins.slice(at);
}
const r = db.agents.updateOne({ id: ID }, { $set: { tools, instructions: ins, updatedAt: new Date() } });
const b = db.agents.findOne({ id: ID });
print(JSON.stringify({ matched: r.matchedCount, modified: r.modifiedCount, tools: b.tools.length, has_tool: b.tools.includes(T), chars: b.instructions.length, has_section: b.instructions.includes('Animation requests (decide FIRST') }));
