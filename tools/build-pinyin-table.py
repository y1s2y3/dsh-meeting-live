#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成插件内置的「无声调拼音表」src/lib/pinyin-table.js。

数据来源：npm 包 pinyin-data@1.0.0（ISC License，源自 bopomofo）。
只保留 GB2312 汉字（约 6763 个），按音节分组；多音字保留全部读音，
以便业务术语的近音匹配（同音 / 近音）使用。

用法（在仓库根目录）：
  python tools/build-pinyin-table.py [全拼数据.js 的路径]
不传路径时自动尝试 ../_tmp/pinyin-data/package/全拼数据.js。
"""
import json
import os
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
DEFAULT_SOURCE = os.path.join(REPO, '..', '_tmp', 'pinyin-data', 'package', '全拼数据.js')
TARGET = os.path.join(REPO, 'src', 'lib', 'pinyin-table.js')

# 带声调的 ü 系列统一换成 v，避免 NFD 去掉声调时丢掉 ü 的信息。
UMLAUT = {'ǖ': 'v', 'ǘ': 'v', 'ǚ': 'v', 'ǜ': 'v', 'ü': 'v'}


def strip_tone(pinyin: str) -> str:
    """把 lǜ / zhòng 这类带声调拼音转成无声调的 lv / zhong。"""
    text = ''.join(UMLAUT.get(ch, ch) for ch in pinyin.strip().lower())
    decomposed = unicodedata.normalize('NFD', text)
    base = ''.join(ch for ch in decomposed if not unicodedata.combining(ch))
    return base


def is_gb2312_hanzi(char: str) -> bool:
    if len(char) != 1:
        return False
    if not ('\u4e00' <= char <= '\u9fff'):
        return False
    try:
        char.encode('gb2312')
        return True
    except UnicodeEncodeError:
        return False


def main() -> int:
    source = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SOURCE
    if not os.path.exists(source):
        print(f'[错误] 找不到拼音数据：{source}')
        return 1
    raw = open(source, encoding='utf-8').read()
    # 文件里是 `const 带音调拼音=Object.freeze({...})`，后面可能还有别的常量；
    # 用 raw_decode 只解析 Object.freeze( 之后的那一个对象。
    anchor = raw.find('Object.freeze')
    start = raw.find('{', anchor if anchor >= 0 else 0)
    if start < 0:
        print('[错误] 拼音数据里没找到对象字面量')
        return 1
    table, _end = json.JSONDecoder().raw_decode(raw, start)

    syllables = {}
    kept_chars = set()
    skipped = 0
    for char, value in table.items():
        if not is_gb2312_hanzi(char):
            skipped += 1
            continue
        readings = [strip_tone(item) for item in str(value).split(',')]
        readings = [item for item in readings if item and item != 'null']
        if not readings:
            skipped += 1
            continue
        kept_chars.add(char)
        for syllable in set(readings):
            syllables.setdefault(syllable, set()).add(char)

    ordered = {syllable: ''.join(sorted(chars)) for syllable, chars in sorted(syllables.items())}
    lines = []
    lines.append('/**')
    lines.append(' * 常用汉字无声调拼音表：按音节分组，供业务术语的近音匹配使用。')
    lines.append(' *')
    lines.append(' * 数据来源：npm 包 pinyin-data@1.0.0（ISC License，源自 bopomofo）。')
    lines.append(' * 只保留 GB2312 汉字；多音字保留全部读音（同一字会出现在多个音节下）。')
    lines.append(' * 本文件由 tools/build-pinyin-table.py 生成，请勿手动修改。')
    lines.append(' */')
    lines.append('')
    lines.append('export const PINYIN_SYLLABLES = {')
    for syllable, chars in ordered.items():
        lines.append(f'  {json.dumps(syllable, ensure_ascii=False)}: {json.dumps(chars, ensure_ascii=False)},')
    lines.append('}')
    lines.append('')
    content = '\n'.join(lines)
    os.makedirs(os.path.dirname(TARGET), exist_ok=True)
    with open(TARGET, 'w', encoding='utf-8', newline='\n') as handle:
        handle.write(content)

    size = os.path.getsize(TARGET)
    print(f'[完成] 音节 {len(ordered)} 个，汉字 {len(kept_chars)} 个，跳过 {skipped} 个非 GB2312 字符')
    print(f'[输出] {TARGET}（{size / 1024:.1f} KB）')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
