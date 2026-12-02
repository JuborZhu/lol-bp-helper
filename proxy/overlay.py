"""
游戏上方的置顶提示（海克斯三选一时，在每张卡上方标"★ 推荐 · T0" / "第2 · T1"）。

tkinter 透明窗口，鼠标点击穿透、不抢焦点、不出现在任务栏，并设置"截图时排除"（Win10 2004+），
免得下一次截图把提示文字也认进去。游戏要用无边框模式才能盖在上面（独占全屏时任何窗口都盖不住）。
Tk 只能在创建它的线程里用：所有操作经队列交给专门的 UI 线程。
"""

import ctypes
import logging
import queue
import threading

log = logging.getLogger('bp-helper-proxy')

KEY = '#010203'  # 透明色
GOLD, GREY, INK = '#c8aa6e', '#5b5a56', '#f0e6d2'
GWL_EXSTYLE = -20
WS_EX_LAYERED, WS_EX_TRANSPARENT, WS_EX_TOOLWINDOW, WS_EX_NOACTIVATE = 0x80000, 0x20, 0x80, 0x08000000
WDA_EXCLUDEFROMCAPTURE = 0x11


class Overlay:
    def __init__(self):
        self.q = queue.Queue()
        self.thread = None
        self.failed = False

    def _ensure(self):
        if self.thread is None and not self.failed:
            self.thread = threading.Thread(target=self._ui, daemon=True, name='mayhem-overlay')
            self.thread.start()

    def show(self, labels):
        """labels：[{x, y, h, text, best}]，x 是卡片名字的水平中心，y 是名字顶端（屏幕物理像素）。"""
        self._ensure()
        self.q.put(('show', labels))

    def hide(self):
        if self.thread is not None:
            self.q.put(('hide', None))

    def close(self):
        if self.thread is not None:
            self.q.put(('close', None))

    def _ui(self):
        try:
            import tkinter as tk
            import tkinter.font as tkfont
        except ImportError as e:
            log.warning('overlay disabled: %s', e)
            self.failed = True
            return
        try:
            root = tk.Tk()
        except tk.TclError as e:
            log.warning('overlay disabled: %s', e)
            self.failed = True
            return
        root.withdraw()
        root.overrideredirect(True)
        root.attributes('-topmost', True)
        root.attributes('-transparentcolor', KEY)
        root.configure(bg=KEY)
        canvas = tk.Canvas(root, bg=KEY, highlightthickness=0, bd=0)
        canvas.pack(fill='both', expand=True)
        styled = [False]

        def style():
            if styled[0]:
                return
            styled[0] = True
            try:
                hwnd = ctypes.windll.user32.GetParent(root.winfo_id()) or root.winfo_id()
                ex = ctypes.windll.user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
                ctypes.windll.user32.SetWindowLongW(
                    hwnd, GWL_EXSTYLE, ex | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
                ctypes.windll.user32.SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
            except (AttributeError, OSError) as e:
                log.warning('overlay style failed: %s', e)

        def draw(labels):
            canvas.delete('all')
            if not labels:
                root.withdraw()
                return
            size = max(12, min(28, int(min(lb['h'] for lb in labels) * 0.75)))
            font = tkfont.Font(family='Microsoft YaHei UI', size=-size, weight='bold')
            pad = size // 2
            boxes = []
            for lb in labels:
                tw = font.measure(lb['text'])
                w, h = tw + pad * 2, size + pad
                x = int(lb['x'] - w / 2)
                y = int(lb['y'] - h - lb['h'] * 0.6)
                boxes.append((x, y, w, h, lb))
            left = min(b[0] for b in boxes) - 4
            top = min(b[1] for b in boxes) - 4
            right = max(b[0] + b[2] for b in boxes) + 4
            bottom = max(b[1] + b[3] for b in boxes) + 4
            root.geometry(f'{right - left}x{bottom - top}+{left}+{top}')
            for x, y, w, h, lb in boxes:
                x, y = x - left, y - top
                fill = GOLD if lb['best'] else GREY
                canvas.create_rectangle(x, y, x + w, y + h, fill='#010a13', outline=fill, width=2)
                canvas.create_text(x + w / 2, y + h / 2, text=lb['text'], font=font, fill=fill if lb['best'] else INK)
            root.deiconify()
            root.lift()
            root.attributes('-topmost', True)
            root.update_idletasks()
            style()

        def pump():
            try:
                while True:
                    cmd, arg = self.q.get_nowait()
                    if cmd == 'show':
                        draw(arg)
                    elif cmd == 'hide':
                        draw([])
                    elif cmd == 'close':
                        root.destroy()
                        return
            except queue.Empty:
                pass
            root.after(50, pump)

        root.after(50, pump)
        root.mainloop()
