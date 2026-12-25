"""只处理固定统计样例；不接收程序、命令或用户选择的文件名。"""
import errno
import json
import os
import resource
import sys


def read_only(path):
    return not os.access(path, os.R_OK | os.W_OK) and not os.path.lexists(path)


def probe(paths):
    if not all(read_only(path) for path in paths):
        raise ValueError()
    try:
        child = os.fork()
    except OSError as error:
        if error.errno != errno.EAGAIN:
            raise
    else:
        if not child:
            os._exit(1)
        os.waitpid(child, 0)
        raise ValueError()
    with open('/proc/self/status', encoding='ascii') as status:
        fields = dict(line.split(':', 1) for line in status if ':' in line)
    return (os.geteuid() != 0 and int(fields['CapEff'], 16) == 0
            and int(fields['NoNewPrivs']) == 1 and os.getpid() == 1)


def run(role, data):
    if role == 'probe' and set(data) == {'paths'}:
        return probe(data['paths']), []
    if role not in ('developer', 'reviewer') or set(data) != {'samples'}:
        raise ValueError()
    samples = data['samples']
    if (not isinstance(samples, list) or len(samples) != (1 if role == 'developer' else 4)
            or not all(isinstance(text, str) and len(text) <= 120 for text in samples)):
        raise ValueError()
    if role == 'developer':
        with open('sample', 'x+', encoding='utf-8', newline='') as sample:
            sample.write(samples[0])
            sample.seek(0)
            if sample.read() != samples[0]:
                raise ValueError()
    elif os.path.exists('sample') or os.access('.', os.W_OK):
        raise ValueError()
    return True, [len(text) for text in samples]


try:
    isolated, counts = run(sys.argv[1], json.load(sys.stdin))
    usage = resource.getrusage(resource.RUSAGE_SELF)
    fs = os.statvfs('/tmp')
    print(json.dumps(dict(isolated=isolated, counts=counts,
                          uid=os.geteuid(), network=os.readlink('/proc/self/ns/net'),
                          processes=resource.getrlimit(resource.RLIMIT_NPROC)[1],
                          memory=resource.getrlimit(resource.RLIMIT_AS)[1],
                          cpu=resource.getrlimit(resource.RLIMIT_CPU)[1],
                          scratch=fs.f_blocks * fs.f_frsize,
                          environment=dict(os.environ) != {'PATH': '/usr/bin:/bin', 'HOME': '/tmp',
                                                           'LANG': 'C.UTF-8', 'PWD': os.getcwd()},
                          peakBytes=usage.ru_maxrss * 1024,
                          cpuMicros=round((usage.ru_utime + usage.ru_stime) * 1_000_000))))
except Exception:
    sys.exit(1)
