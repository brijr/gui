# slowfs.py <real folder> <mount> <seconds>: a folder whose every read and write takes that long, as on a far network drive
import os, sys, time
from fuse import FUSE, Operations
class Slow(Operations):
    def __init__(self, root, s): self.root, self.s = root, s
    def p(self, x): return os.path.join(self.root, x.lstrip('/'))
    def getattr(self, x, fh=None):
        try: st = os.lstat(self.p(x))
        except OSError as e:
            from fuse import FuseOSError; raise FuseOSError(e.errno)
        return {k: getattr(st, k) for k in ('st_atime', 'st_ctime', 'st_gid', 'st_mode', 'st_mtime', 'st_nlink', 'st_size', 'st_uid')}
    def readdir(self, x, fh): return ['.', '..'] + os.listdir(self.p(x))
    def open(self, x, flags): return os.open(self.p(x), flags)
    def create(self, x, mode, fi=None): return os.open(self.p(x), os.O_RDWR | os.O_CREAT, mode)
    def read(self, x, n, off, fh): time.sleep(self.s); os.lseek(fh, off, 0); return os.read(fh, n)
    def write(self, x, data, off, fh): time.sleep(self.s); os.lseek(fh, off, 0); return os.write(fh, data)
    def truncate(self, x, n, fh=None): time.sleep(self.s); os.truncate(self.p(x), n)
    def unlink(self, x): os.unlink(self.p(x))
    def release(self, x, fh): os.close(fh); return 0
FUSE(Slow(sys.argv[1], float(sys.argv[3])), sys.argv[2], foreground=True, nothreads=True)
