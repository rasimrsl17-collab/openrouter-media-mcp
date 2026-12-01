"""Small, structure-aware edits of librechat.yaml that keep the rest of the file as it is (comments, order).

  python3 lcyaml.py <file> remove-old           remove the old openrouter-media / studio(3600) servers
  STUDIO_SECRET=... python3 lcyaml.py <file> add-studio   add (or replace) mcpServers.studio -> remotion-mcp:3700

Only keys directly under the top-level `mcpServers:` and `mcpSettings:` are touched. A key left without
content is removed (an empty `mcpServers:` or `allowedDomains:` would be read as null, which LibreChat's
config check refuses and then LibreChat does not start).
"""

import re
import sys

OLD_ADDRESSES = re.compile(r'^\s*-\s*["\']?(openrouter-media:3400|studio-mcp:3600|revideo-render:\d+|remotion-mcp:3700|openrouter-media|studio-mcp|revideo-render|remotion-mcp)["\']?\s*$')


def top_section(lines, name):
    """(start, end) line range of a top-level key's block, or None. Converts `name: {}` to block form."""
    for i, l in enumerate(lines):
        m = re.match(rf"^{re.escape(name)}:\s*(\{{\s*\}})?\s*(#.*)?$", l)
        if m:
            if m.group(1):
                lines[i] = f"{name}:"
            end = i + 1
            while end < len(lines) and (not lines[end].strip() or lines[end].startswith((" ", "\t", "#"))):
                end += 1
            # trailing blank/comment lines belong to the next section
            while end > i + 1 and (not lines[end - 1].strip() or lines[end - 1].lstrip().startswith("#")):
                end -= 1
            return i, end
        if re.match(rf"^{re.escape(name)}:\s*\S", l):
            sys.exit(f"XƏTA: '{name}:' sətri anlaşılmadı (inline yazılıb): {l.strip()}")
    return None


def child_indent(lines, start, end):
    for l in lines[start + 1:end]:
        if l.strip() and not l.lstrip().startswith("#"):
            return len(l) - len(l.lstrip())
    return 2


def child_block(lines, start, end, key):
    """(s, e) of `key:` directly under the section, or None."""
    ind = child_indent(lines, start, end)
    for i in range(start + 1, end):
        if re.match(rf"^ {{{ind}}}{re.escape(key)}:\s*(#.*)?$", lines[i]):
            e = i + 1
            while e < end and (not lines[e].strip() or len(lines[e]) - len(lines[e].lstrip()) > ind):
                e += 1
            while e > i + 1 and not lines[e - 1].strip():
                e -= 1
            return i, e
    return None


def drop_server(lines, key, only_if=None):
    sec = top_section(lines, "mcpServers")
    if not sec:
        return False
    b = child_block(lines, *sec, key)
    if not b:
        return False
    if only_if and not any(only_if in l for l in lines[b[0]:b[1]]):
        print(f"saxlanıldı: mcpServers.{key}")
        return False
    del lines[b[0]:b[1]]
    print(f"silindi: mcpServers.{key}")
    return True


def clean_settings(lines, keep_new):
    sec = top_section(lines, "mcpSettings")
    if not sec:
        return
    removed = 0
    for key in ("allowedAddresses", "allowedDomains"):
        sec = top_section(lines, "mcpSettings")
        b = child_block(lines, *sec, key)
        if not b:
            continue
        for i in range(b[1] - 1, b[0], -1):
            m = OLD_ADDRESSES.match(lines[i])
            if m and not (keep_new and m.group(1).startswith("remotion-mcp")):
                del lines[i]
                removed += 1
    if removed:
        print(f"mcpSettings-dən köhnə ünvanlar silindi: {removed}")


def add_to_list(lines, key, value):
    sec = top_section(lines, "mcpSettings")
    b = child_block(lines, *sec, key)
    if not b:
        return False
    if any(re.search(rf'["\']?{re.escape(value)}["\']?\s*$', l) for l in lines[b[0] + 1:b[1]]):
        return True
    ind = child_indent(lines, *sec)
    item = next((l for l in lines[b[0] + 1:b[1]] if l.strip().startswith("-")), None)
    pad = (len(item) - len(item.lstrip())) if item else ind + 2
    lines.insert(b[0] + 1, " " * pad + f'- "{value}"')
    print(f"mcpSettings.{key}: {value} əlavə edildi")
    return True


def has_content(lines, s, e):
    return any(l.strip() and not l.lstrip().startswith("#") for l in lines[s + 1:e])


def prune(lines):
    """Removes keys that were emptied: mcpSettings lists, then mcpSettings / mcpServers themselves."""
    sec = top_section(lines, "mcpSettings")
    if sec:
        for key in ("allowedAddresses", "allowedDomains"):
            sec = top_section(lines, "mcpSettings")
            b = child_block(lines, *sec, key)
            if b and not has_content(lines, *b):
                del lines[b[0]:b[1]]
                print(f"boş qalan mcpSettings.{key} silindi")
    for name in ("mcpSettings", "mcpServers"):
        sec = top_section(lines, name)
        if sec and not has_content(lines, *sec):
            del lines[sec[0]:sec[1]]
            print(f"boş qalan {name} silindi")


def main():
    path, action = sys.argv[1], sys.argv[2]
    lines = open(path, encoding="utf-8").read().split("\n")
    if action == "remove-old":
        drop_server(lines, "openrouter-media")
        drop_server(lines, "studio", only_if="studio-mcp:3600")
        clean_settings(lines, keep_new=True)
        prune(lines)
    elif action == "add-studio":
        import os
        secret = os.environ.get("STUDIO_SECRET") or (sys.argv[3] if len(sys.argv) > 3 else "")
        if not re.fullmatch(r"[A-Za-z0-9_\-]{16,200}", secret):
            sys.exit("XƏTA: STUDIO_SECRET boşdur və ya yanlışdır")
        drop_server(lines, "openrouter-media")
        drop_server(lines, "studio")
        drop_server(lines, "remotion")
        clean_settings(lines, keep_new=False)
        sec = top_section(lines, "mcpServers")
        if not sec:
            lines += ["", "mcpServers:"]
            sec = top_section(lines, "mcpServers")
        ind = " " * child_indent(lines, *sec)
        block = [
            f"{ind}studio:",
            f"{ind}  type: streamable-http",
            f"{ind}  url: http://remotion-mcp:3700/mcp",
            f"{ind}  headers:",
            f'{ind}    X-API-Key: "{secret}"',
            # a user placeholder under headers blocks startup tool discovery; requestHeaders are sent per user
            f"{ind}  requestHeaders:",
            f'{ind}    X-User-ID: "{{{{LIBRECHAT_USER_ID}}}}"',
            f"{ind}  timeout: 300000",
            f"{ind}  initTimeout: 30000",
            f"{ind}  serverInstructions: true",
            f"{ind}  requiresOAuth: false",
            f"{ind}  chatMenu: false",
        ]
        lines[sec[0] + 1:sec[0] + 1] = block
        print("mcpServers.studio əlavə edildi")
        if not top_section(lines, "mcpSettings"):
            lines += ["", "mcpSettings:", "  allowedAddresses:", '    - "remotion-mcp:3700"']
            print("mcpSettings.allowedAddresses yaradıldı")
        else:
            if not add_to_list(lines, "allowedAddresses", "remotion-mcp:3700"):
                sec = top_section(lines, "mcpSettings")
                ind2 = " " * child_indent(lines, *sec)
                lines[sec[0] + 1:sec[0] + 1] = [f"{ind2}allowedAddresses:", f'{ind2}  - "remotion-mcp:3700"']
                print("mcpSettings.allowedAddresses yaradıldı")
            add_to_list(lines, "allowedDomains", "remotion-mcp")
        prune(lines)
    else:
        sys.exit("unknown action")
    with open(path, "r+", encoding="utf-8") as f:
        f.seek(0)
        f.write("\n".join(lines))
        f.truncate()


main()
