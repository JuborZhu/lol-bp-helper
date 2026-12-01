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


def main():
    shutil.rmtree(BUILD, ignore_errors=True)
    os.makedirs(STAGE)
    stage_plugin()
    stage_pengu()
    data = [
        (os.path.join(STAGE, 'index.js'), '.'),
        (os.path.join(PROXY, 'app.html'), '.'),
        (os.path.join(PROXY, 'app.js'), '.'),
        (os.path.join(STAGE, 'PenguLoader'), 'PenguLoader'),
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
