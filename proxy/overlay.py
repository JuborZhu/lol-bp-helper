"""
游戏上方的置顶提示（海克斯三选一时，在每张卡上方标"★ 推荐 · T0" / "第2 · T1"）。

tkinter 透明窗口，鼠标点击穿透、不抢焦点、不出现在任务栏，并设置"截图时排除"（Win10 2004+），
免得下一次截图把提示文字也认进去。游戏要用无边框模式才能盖在上面（独占全屏时任何窗口都盖不住）。
Tk 只能在创建它的线程里用：所有操作经队列交给专门的 UI 线程。

对局开始（arm）就建好窗口并一直显示着：没有卡时缩成左上角 1 个像素。不用 Tk 的 withdraw / deiconify
反复隐藏再显示——游戏在前台时，重新显示的窗口要切出去再切回来才会盖到游戏上面。显示、置顶都直接调
SetWindowPos（HWND_TOPMOST + 不激活），对局中每 0.5 秒再置顶一次，防止被游戏窗口压到下面。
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
HWND_TOPMOST = -1
SWP_NOSIZE, SWP_NOMOVE, SWP_NOACTIVATE, SWP_SHOWWINDOW = 0x1, 0x2, 0x10, 0x40
SW_HIDE = 0
PARK = '#010a13'  # 没有卡时留在左上角的那 1 个像素（接近黑色，看不出来）
RAISE_EVERY = 10  # 每 10 次 pump（0.5 秒）重新置顶一次


class Overlay:
    def __init__(self):
        self.q = queue.Queue()
        self.thread = None
        self.failed = False

    def _ensure(self):
        if self.thread is None and not self.failed:
            self.thread = threading.Thread(target=self._ui, daemon=True, name='mayhem-overlay')
            self.thread.start()

    def arm(self):
        """对局开始：建好窗口挂在最上层（没有卡时只有 1 个像素），之后出卡直接画。"""
        self._ensure()
        self.q.put(('arm', None))

    def off(self):
        """对局结束：整个窗口隐藏，不再置顶。"""
        if self.thread is not None:
            self.q.put(('off', None))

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
        root.overrideredirect(True)
        root.attributes('-topmost', True)
        root.attributes('-transparentcolor', KEY)
        root.configure(bg=PARK)
        root.geometry('1x1+0+0')
        canvas = tk.Canvas(root, bg=PARK, highlightthickness=0, bd=0)
        canvas.pack(fill='both', expand=True)
        root.update_idletasks()
        user32 = ctypes.windll.user32
        user32.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                                        ctypes.c_int, ctypes.c_int, ctypes.c_uint]
        hwnd = user32.GetParent(root.winfo_id()) or root.winfo_id()
        try:
            ex = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
            user32.SetWindowLongW(
                hwnd, GWL_EXSTYLE, ex | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
            user32.SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
        except (AttributeError, OSError) as e:
            log.warning('overlay style failed: %s', e)
        armed = [False]

        def on_top():
            user32.SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0,
                                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW)

        def park():
            canvas.delete('all')
            root.configure(bg=PARK)
            canvas.configure(bg=PARK)
            root.geometry('1x1+0+0')
            root.update_idletasks()

        def draw(labels):
            if not labels:
                park()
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
            canvas.delete('all')
            root.configure(bg=KEY)
            canvas.configure(bg=KEY)
            root.geometry(f'{right - left}x{bottom - top}+{left}+{top}')
            for x, y, w, h, lb in boxes:
                x, y = x - left, y - top
                fill = GOLD if lb['best'] else GREY
                canvas.create_rectangle(x, y, x + w, y + h, fill='#010a13', outline=fill, width=2)
                canvas.create_text(x + w / 2, y + h / 2, text=lb['text'], font=font, fill=fill if lb['best'] else INK)
            root.update_idletasks()

        def pump(tick=0):
            try:
                while True:
                    cmd, arg = self.q.get_nowait()
                    if cmd == 'close':
                        root.destroy()
                        return
                    if cmd == 'off':
                        armed[0] = False
                        park()
                        user32.ShowWindow(hwnd, SW_HIDE)
                        continue
                    if cmd in ('arm', 'show'):
                        armed[0] = True
                    if cmd == 'show':
                        draw(arg)
                    elif cmd == 'hide':
                        park()
                    if armed[0]:
                        on_top()
            except queue.Empty:
                pass
            except (tk.TclError, OSError) as e:
                log.warning('overlay failed: %s', e)
            if armed[0] and tick % RAISE_EVERY == 0:
                on_top()
            root.after(50, pump, tick + 1)

        user32.ShowWindow(hwnd, SW_HIDE)
        root.after(50, pump)
        root.mainloop()
