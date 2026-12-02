"""
打包给朋友用的单文件安装器：python bp-helper/build_exe.py  →  bp-helper/dist/BP助手.exe

朋友版和自己用的区别：
  - 插件的默认英雄池为空（朋友自己在「英雄池」页添加）
  - 内置 Pengu Loader 程序文件（朋友电脑上没有已激活的 Pengu 时自动安装），不带本机的设置、datastore、其他插件
"""

import os
import re
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'proxy'))
import cn_data  # noqa: E402

ROOT = os.path.dirname(os.path.abspath(__file__))
PROXY = os.path.join(ROOT, 'proxy')
BUILD = os.path.join(ROOT, 'build')
STAGE = os.path.join(BUILD, 'stage')
DIST = os.path.join(ROOT, 'dist')
PENGU_SRC = r'D:\Programs\PenguLoader'
# Pengu Loader 的程序文件（core.dll 是加载器本体，其余是它的管理界面）
PENGU_FILES = ['core.dll', 'Pengu Loader.exe', 'ModernWpf.dll', 'ModernWpf.Controls.dll',
               'Ookii.Dialogs.Wpf.dll', 'System.ValueTuple.dll', 'version']
NAME = 'BP助手'
# 国服海克斯大乱斗统计：每次打包时下载最新的一份放进 exe（运行时不连 GitHub）；下载不了用上次的
CN_CACHE = r'D:\cache\bp-helper\cn-data'


def stage_plugin():
    with open(os.path.join(ROOT, 'index.js'), encoding='utf-8') as f:
        src = f.read()
    out, n = re.subn(r'export const DEFAULT_POOL = \{.*?\n\};', 'export const DEFAULT_POOL = {};', src, flags=re.S)
    if n != 1:
        sys.exit('index.js 里没找到 DEFAULT_POOL，打包中止')
    with open(os.path.join(STAGE, 'index.js'), 'w', encoding='utf-8', newline='') as f:
        f.write(out)


def stage_pengu():
    dst = os.path.join(STAGE, 'PenguLoader')
    os.makedirs(dst)
    for name in PENGU_FILES:
        shutil.copyfile(os.path.join(PENGU_SRC, name), os.path.join(dst, name))
    with open(os.path.join(dst, 'config'), 'w', encoding='utf-8') as f:
        f.write('Language=中文\n')


def stage_cn_data():
    dst = os.path.join(STAGE, 'cn-data')
    m = cn_data.fetch_bundle(dst, cache_dir=CN_CACHE)
    shutil.copytree(dst, CN_CACHE, dirs_exist_ok=True)  # 下次下载不了时用，也是自己用 Python 跑时读的那份
    print(f"国服数据 v{m['seq']}（{m['patch']}，截至 {m.get('snapshot_at', '')}）")


def main():
    shutil.rmtree(BUILD, ignore_errors=True)
    os.makedirs(STAGE)
    stage_plugin()
    stage_pengu()
    stage_cn_data()
    data = [
        (os.path.join(STAGE, 'index.js'), '.'),
        (os.path.join(PROXY, 'app.html'), '.'),
        (os.path.join(PROXY, 'app.js'), '.'),
        (os.path.join(PROXY, 'aram.js'), '.'),
        (os.path.join(PROXY, 'winocr.ps1'), '.'),
        (os.path.join(STAGE, 'PenguLoader'), 'PenguLoader'),
        (os.path.join(STAGE, 'cn-data'), 'cn-data'),
    ]
    cmd = [sys.executable, '-m', 'PyInstaller', '--noconfirm', '--clean', '--onefile', '--windowed',
           '--name', NAME, '--distpath', DIST, '--workpath', os.path.join(BUILD, 'work'), '--specpath', BUILD,
           '--paths', PROXY]
    for src, dst in data:
        cmd += ['--add-data', f'{src}{os.pathsep}{dst}']
    cmd.append(os.path.join(PROXY, 'bp_helper_exe.py'))
    subprocess.run(cmd, check=True)
    exe = os.path.join(DIST, f'{NAME}.exe')
    print(f'\n完成：{exe}（{os.path.getsize(exe) / 1e6:.1f} MB）')


if __name__ == '__main__':
    main()
