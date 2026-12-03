import os
import struct
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
import dxgi_capture  # noqa: E402


def half_rgba(*pixels):
    return b''.join(struct.pack('<4e', *p) for p in pixels)


class HdrToBgraTest(unittest.TestCase):
    def test_converts_scrgb_to_srgb_bgra(self):
        # 黑、白、线性 0.2140（sRGB 128）、纯红、超过白色的高光
        buf = half_rgba((0, 0, 0, 1), (1, 1, 1, 1), (0.2140, 0.2140, 0.2140, 1), (1, 0, 0, 1), (6, 6, 6, 1))
        out = dxgi_capture.hdr_to_bgra(buf, 5, 1)
        px = [tuple(out[i * 4:i * 4 + 4]) for i in range(5)]
        self.assertEqual(px[0], (0, 0, 0, 255))
        self.assertEqual(px[1], (255, 255, 255, 255))
        self.assertTrue(all(abs(c - 128) <= 1 for c in px[2][:3]))
        self.assertEqual(px[3], (0, 0, 255, 255))  # 红色在 BGRA 的第三个字节
        self.assertEqual(px[4], (255, 255, 255, 255))  # 高光截到白

    def test_divides_by_sdr_white(self):
        # SDR 内容亮度调高时（white = 2.5），scRGB 2.5 才是白色
        out = dxgi_capture.hdr_to_bgra(half_rgba((2.5, 2.5, 2.5, 1), (1, 1, 1, 1)), 2, 1, white=2.5)
        self.assertEqual(tuple(out[:4]), (255, 255, 255, 255))
        self.assertTrue(150 < out[4] < 190)  # 1 / 2.5 = 0.4 线性 → sRGB 约 170


if __name__ == '__main__':
    unittest.main()
