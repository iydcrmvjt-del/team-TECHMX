#!/usr/bin/env python3
"""
Sync & Safely Minify Team TaskFlow frontend files into worker.js.
- Keeps source files (index.html, sheet.html, sw.js, apps_script.gs) 100% readable.
- Safely minifies HTML/CSS/JS before embedding into worker.js.
- Stores UTF-8 cleanly (avoiding bloated \\uXXXX escapes for Thai text).
- Automatically validates JS syntax of all minified outputs & worker.js before saving.
"""
import gzip
import json
import os
import re
import subprocess
import tempfile

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKER_PATH = os.path.join(BASE_DIR, 'worker.js')
INDEX_PATH = os.path.join(BASE_DIR, 'index.html')
SW_PATH = os.path.join(BASE_DIR, 'sw.js')
SHEET_PATH = os.path.join(BASE_DIR, 'sheet.html')
LINKS_PATH = os.path.join(BASE_DIR, 'links.html')
LEAVES_PATH = os.path.join(BASE_DIR, 'leaves.html')
EQUIPMENT_PATH = os.path.join(BASE_DIR, 'equipment.html')
COMMISSION_PATH = os.path.join(BASE_DIR, 'commission.html')
MANIFEST_PATH = os.path.join(BASE_DIR, 'manifest.json')
GAS_PATH = os.path.join(BASE_DIR, 'apps_script.gs')


def js_dumps(s: str) -> str:
    """Serialize string as valid JS string literal using compact UTF-8."""
    return (
        json.dumps(s, ensure_ascii=False)
        .replace('\u2028', '\\u2028')
        .replace('\u2029', '\\u2029')
    )


def minify_css(css: str) -> str:
    # Remove CSS comments
    css = re.sub(r'/\*[\s\S]*?\*/', '', css)
    # Trim each line & remove empty lines
    lines = [line.strip() for line in css.splitlines() if line.strip()]
    out = ' '.join(lines)
    # Collapse multiple spaces
    out = re.sub(r'\s{2,}', ' ', out)
    # Safe spacing cleanup around braces and semicolons (keeps calc() and media queries intact)
    out = re.sub(r'\s*\{\s*', '{', out)
    out = re.sub(r'\s*\}\s*', '}', out)
    out = re.sub(r'\s*;\s*', ';', out)
    out = re.sub(r';\}', '}', out)
    out = re.sub(r'\s*,\s*', ',', out)
    return out.strip()


def _can_start_regex(prev_sig_char: str, prev_word: str) -> bool:
    """Determine whether a '/' at the current position can start a JS RegExp literal."""
    if prev_word in (
        'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void',
        'delete', 'new', 'do', 'else', 'of', 'yield', 'await'
    ):
        return True
    if not prev_sig_char:
        return True
    # After identifier, number, ), ], }, ++, -- it is division; otherwise regex
    if prev_sig_char in '([{:;,=!?&|+-*~^%<>':
        return True
    return False


def _clean_html_template_chunk(chunk: str) -> str:
    """Lightly compact indentation inside HTML-looking template literal chunks without touching text newlines."""
    if '<' not in chunk:
        return chunk
    # Remove HTML comments inside template strings
    chunk = re.sub(r'<!--[\s\S]*?-->', '', chunk)
    # Trim indentation after newlines inside HTML templates
    chunk = re.sub(r'\n[ \t]+', '\n', chunk)
    chunk = re.sub(r'\n{2,}', '\n', chunk)
    return chunk


def minify_js(code: str) -> str:
    """
    Safe tokenizer-based JavaScript minifier:
    - Preserves strings, regex literals, and template literals (compacts HTML indentation inside HTML templates only).
    - Strips // and /* */ comments outside literals.
    - Removes blank lines, leading/trailing indentation, and redundant horizontal spaces.
    - Preserves newlines between statements so JS ASI never breaks.
    """
    n = len(code)
    i = 0
    out = []

    # Stack for nested template literal expressions: each entry is brace depth inside `${ ... }`
    template_brace_stack = []
    prev_sig_char = ''
    prev_word = ''

    def update_prev(ch: str):
        nonlocal prev_sig_char, prev_word
        if ch.isalnum() or ch in '_$':
            if prev_sig_char and (prev_sig_char.isalnum() or prev_sig_char in '_$'):
                prev_word += ch
            else:
                prev_word = ch
            prev_sig_char = ch
        elif not ch.isspace():
            prev_word = ''
            prev_sig_char = ch

    def read_template_text(start_idx: int):
        """Read template literal text starting after ` or } until unescaped ` or ${."""
        j = start_idx
        buf = []
        while j < n:
            c = code[j]
            if c == '\\' and j + 1 < n:
                buf.append(c)
                buf.append(code[j + 1])
                j += 2
                continue
            if c == '`':
                out.append(_clean_html_template_chunk(''.join(buf)))
                out.append('`')
                update_prev('`')
                return j + 1, False
            if c == '$' and j + 1 < n and code[j + 1] == '{':
                out.append(_clean_html_template_chunk(''.join(buf)))
                out.append('${')
                template_brace_stack.append(0)
                update_prev('{')
                return j + 2, True
            buf.append(c)
            j += 1
        out.append(''.join(buf))
        return j, False

    while i < n:
        c = code[i]
        nxt = code[i + 1] if i + 1 < n else ''

        # Line comment //
        if c == '/' and nxt == '/':
            i += 2
            while i < n and code[i] != '\n':
                i += 1
            continue

        # Block comment /* ... */
        if c == '/' and nxt == '*':
            i += 2
            has_nl = False
            while i + 1 < n and not (code[i] == '*' and code[i + 1] == '/'):
                if code[i] == '\n':
                    has_nl = True
                i += 1
            i += 2
            out.append('\n' if has_nl else ' ')
            continue

        # Single or double quoted string
        if c in ("'", '"'):
            quote = c
            start = i
            i += 1
            while i < n:
                if code[i] == '\\' and i + 1 < n:
                    i += 2
                    continue
                if code[i] == quote:
                    i += 1
                    break
                i += 1
            out.append(code[start:i])
            prev_sig_char = quote
            prev_word = ''
            continue

        # Template literal `...`
        if c == '`':
            out.append('`')
            i, _ = read_template_text(i + 1)
            continue

        # Closing brace of template expression `${ ... }`
        if c == '}' and template_brace_stack:
            if template_brace_stack[-1] == 0:
                template_brace_stack.pop()
                out.append('}')
                i, _ = read_template_text(i + 1)
                continue
            else:
                template_brace_stack[-1] -= 1
                out.append('}')
                update_prev('}')
                i += 1
                continue

        if c == '{' and template_brace_stack:
            template_brace_stack[-1] += 1
            out.append('{')
            update_prev('{')
            i += 1
            continue

        # Regex literal /.../flags
        if c == '/' and _can_start_regex(prev_sig_char, prev_word):
            start = i
            i += 1
            in_class = False
            while i < n:
                rc = code[i]
                if rc == '\\' and i + 1 < n:
                    i += 2
                    continue
                if rc == '[':
                    in_class = True
                elif rc == ']':
                    in_class = False
                elif rc == '/' and not in_class:
                    i += 1
                    while i < n and code[i].isalpha():
                        i += 1
                    break
                elif rc == '\n':
                    # Not a valid regex, fall back
                    break
                i += 1
            out.append(code[start:i])
            prev_sig_char = '/'
            prev_word = ''
            continue

        # Whitespace outside literals
        if c in ' \t\r':
            while i < n and code[i] in ' \t\r':
                i += 1
            if out and not out[-1].endswith((' ', '\n', '\t')):
                out.append(' ')
            continue

        if c == '\n':
            # Trim trailing space before newline
            if out and out[-1] == ' ':
                out.pop()
            if out and not out[-1].endswith('\n'):
                out.append('\n')
            i += 1
            # Skip leading indentation on next line
            while i < n and code[i] in ' \t\r':
                i += 1
            continue

        out.append(c)
        update_prev(c)
        i += 1

    return ''.join(out).strip()


def minify_html(html: str) -> str:
    """Minify HTML markup, inline <style> blocks, and inline <script> blocks safely."""
    pattern = re.compile(r'(<script\b[^>]*>[\s\S]*?</script>|<style\b[^>]*>[\s\S]*?</style>)', re.I)
    parts = pattern.split(html)
    result = []

    for idx, part in enumerate(parts):
        if idx % 2 == 0:
            # Pure HTML markup
            chunk = re.sub(r'<!--[\s\S]*?-->', '', part)
            lines = [line.strip() for line in chunk.splitlines() if line.strip()]
            # Join with newline (safe for inline spacing and readability), collapse space between block tags
            compact = '\n'.join(lines)
            compact = re.sub(r'[ \t]{2,}', ' ', compact)
            result.append(compact)
        else:
            # Either <script> or <style>
            m_style = re.match(r'^(\s*<style\b[^>]*>)([\s\S]*?)(</style>\s*)$', part, re.I)
            if m_style:
                result.append(m_style.group(1) + minify_css(m_style.group(2)) + m_style.group(3))
                continue

            m_script = re.match(r'^(\s*<script\b[^>]*>)([\s\S]*?)(</script>\s*)$', part, re.I)
            if m_script:
                open_tag, body, close_tag = m_script.group(1), m_script.group(2), m_script.group(3)
                if 'src=' in open_tag.lower() or not body.strip():
                    result.append(open_tag.strip() + body.strip() + close_tag.strip())
                else:
                    result.append(open_tag.strip() + '\n' + minify_js(body) + '\n' + close_tag.strip())
                continue

            result.append(part)

    return '\n'.join(p for p in result if p).strip()


def validate_js_syntax(label: str, js_code: str, is_esm: bool = False):
    """Validate JavaScript syntax via macOS JavaScriptCore (osascript -l JavaScript)."""
    code_to_check = re.sub(r'\bexport\s+default\s+', 'const __default = ', js_code, count=1) if is_esm else js_code
    with tempfile.NamedTemporaryFile('w', suffix='.js', delete=False, encoding='utf-8') as tf:
        tf.write(code_to_check)
        tmp_path = tf.name
    try:
        jxa = (
            'ObjC.import("Foundation");'
            f'var s = $.NSString.stringWithContentsOfFileEncodingError("{tmp_path}", $.NSUTF8StringEncoding, null).js;'
            'new Function(s);'
            '"OK";'
        )
        proc = subprocess.run(['osascript', '-l', 'JavaScript', '-e', jxa], capture_output=True, text=True)
        if proc.returncode != 0:
            raise SyntaxError(f'JS syntax check failed for {label}:\n{proc.stderr.strip()}')
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)


def validate_html_scripts(label: str, html: str):
    scripts = re.findall(r'<script(?:\s+[^>]*)?>([\s\S]*?)</script>', html, re.I)
    for idx, sc in enumerate(scripts):
        if sc.strip():
            validate_js_syntax(f'{label} <script #{idx + 1}>', sc)


def main():
    with open(GAS_PATH, 'r', encoding='utf-8') as f:
        gas_content = f.read()

    # 1. Keep GOOGLE_APPS_SCRIPT_TEMPLATE in source index.html synced with apps_script.gs
    with open(INDEX_PATH, 'r', encoding='utf-8') as f:
        index_content = f.read()

    gas_prefix = 'const GOOGLE_APPS_SCRIPT_TEMPLATE = '
    gas_suffix = '\n\n      window.appActions = {'
    gs = index_content.find(gas_prefix)
    assert gs != -1, 'Could not find GOOGLE_APPS_SCRIPT_TEMPLATE in index.html'
    ge = index_content.find(gas_suffix, gs)
    assert ge != -1, 'Could not find window.appActions after template in index.html'

    updated_index = index_content[:gs + len(gas_prefix)] + json.dumps(gas_content) + ';' + index_content[ge:]
    if updated_index != index_content:
        with open(INDEX_PATH, 'w', encoding='utf-8') as f:
            f.write(updated_index)
        index_content = updated_index

    with open(SW_PATH, 'r', encoding='utf-8') as f:
        sw_content = f.read()

    with open(SHEET_PATH, 'r', encoding='utf-8') as f:
        sheet_content = f.read()

    with open(LINKS_PATH, 'r', encoding='utf-8') as f:
        links_content = f.read()

    with open(LEAVES_PATH, 'r', encoding='utf-8') as f:
        leaves_content = f.read()

    with open(EQUIPMENT_PATH, 'r', encoding='utf-8') as f:
        equipment_content = f.read()

    with open(COMMISSION_PATH, 'r', encoding='utf-8') as f:
        commission_content = f.read()

    with open(MANIFEST_PATH, 'r', encoding='utf-8') as f:
        manifest_content = f.read().strip()

    with open(WORKER_PATH, 'r', encoding='utf-8') as f:
        worker_content = f.read()

    # 2. Minify frontend assets for worker.js (source files remain untouched & readable!)
    min_index = minify_html(index_content)
    min_sheet = minify_html(sheet_content)
    min_links = minify_html(links_content)
    min_leaves = minify_html(leaves_content)
    min_equipment = minify_html(equipment_content)
    min_commission = minify_html(commission_content)
    min_sw = minify_js(sw_content)

    # 3. Validate JS syntax of every minified bundle BEFORE writing worker.js
    validate_html_scripts('minified index.html', min_index)
    validate_html_scripts('minified sheet.html', min_sheet)
    validate_html_scripts('minified links.html', min_links)
    validate_html_scripts('minified leaves.html', min_leaves)
    validate_html_scripts('minified equipment.html', min_equipment)
    validate_html_scripts('minified commission.html', min_commission)
    validate_js_syntax('minified sw.js', min_sw)

    # 4. Embed into worker.js
    prefix_start = 'const INDEX_HTML = '
    suffix_end = '\nconst ICON_SVG = '
    start_idx = worker_content.find(prefix_start)
    assert start_idx != -1, 'Could not find INDEX_HTML in worker.js'
    end_idx = worker_content.find(suffix_end, start_idx)
    assert end_idx != -1, 'Could not find ICON_SVG in worker.js'

    embedded_block = (
        'const INDEX_HTML = ' + js_dumps(min_index) + ';\n'
        'const SW_JS = ' + js_dumps(min_sw) + ';\n'
        'const MANIFEST_JSON = ' + js_dumps(manifest_content) + ';\n'
        'const SHEET_HTML = ' + js_dumps(min_sheet) + ';\n'
        'const LINKS_HTML = ' + js_dumps(min_links) + ';\n'
        'const LEAVES_HTML = ' + js_dumps(min_leaves) + ';\n'
        'const EQUIPMENT_HTML = ' + js_dumps(min_equipment) + ';\n'
        'const COMMISSION_HTML = ' + js_dumps(min_commission) + ';\n'
        'const APPS_SCRIPT_CODE = ' + js_dumps(gas_content) + ';'
    )

    new_worker = worker_content[:start_idx] + embedded_block + worker_content[end_idx:]

    # 5. Validate final worker.js syntax before saving
    validate_js_syntax('worker.js', new_worker, is_esm=True)

    old_worker_bytes = len(worker_content.encode('utf-8'))
    new_worker_bytes = len(new_worker.encode('utf-8'))
    old_worker_gz = len(gzip.compress(worker_content.encode('utf-8')))
    new_worker_gz = len(gzip.compress(new_worker.encode('utf-8')))

    with open(WORKER_PATH, 'w', encoding='utf-8') as f:
        f.write(new_worker)

    print('Minified & synced into worker.js successfully (all JS syntax verified)!')
    print(f'  index.html : {len(index_content.encode())/1024:6.1f} KB -> {len(min_index.encode())/1024:6.1f} KB (gzip {len(gzip.compress(min_index.encode()))/1024:.1f} KB)')
    print(f'  sheet.html : {len(sheet_content.encode())/1024:6.1f} KB -> {len(min_sheet.encode())/1024:6.1f} KB (gzip {len(gzip.compress(min_sheet.encode()))/1024:.1f} KB)')
    print(f'  links.html : {len(links_content.encode())/1024:6.1f} KB -> {len(min_links.encode())/1024:6.1f} KB (gzip {len(gzip.compress(min_links.encode()))/1024:.1f} KB)')
    print(f'  leaves.html: {len(leaves_content.encode())/1024:6.1f} KB -> {len(min_leaves.encode())/1024:6.1f} KB (gzip {len(gzip.compress(min_leaves.encode()))/1024:.1f} KB)')
    print(f'  sw.js      : {len(sw_content.encode())/1024:6.1f} KB -> {len(min_sw.encode())/1024:6.1f} KB')
    print(f'  worker.js  : {old_worker_bytes/1024:6.1f} KB -> {new_worker_bytes/1024:6.1f} KB (gzip {old_worker_gz/1024:.1f} KB -> {new_worker_gz/1024:.1f} KB)')


if __name__ == '__main__':
    main()
