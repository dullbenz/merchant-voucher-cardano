"""Exponent chunks for SealDraw verification (spec/sealdraw-v3.md): the
signed-digit walk of pi^ell * x^(2^T mod ell), packed into checkpoints of at
most `cap` group operations with their product witnesses, and the optional
factor refinement of composite hints. prove_v3.py builds proofs with these.

`exponent.py --split` (stdin: {d, ell, y, pi, iterations, start, counts})
re-cuts a stretch of the walk at a live checkpoint. Standard library only."""
import json
import os
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from hints import product

def pair(a):
    return list(map(str,a))

def operation(d,a,b):
    result,hint=product(d,a,b)
    return result,[pair(result),pair(hint)]

def digit(a,b):
    if a%2==0:return 0
    v=2-a%4
    if a%8 in (3,5) and b%4==2:return -v
    return v

def chunks(f,cap,start=None,counts=None):
    """Signed exponent chunks in canonical order. Without counts, each chunk is
    packed greedily to at most cap operations. With start and counts (the local
    test replay's split of one over-budget chunk), the chunks resume at that
    exact checkpoint and chunk i consumes exactly counts[i] digits."""
    d=int(f["d"])
    pi=tuple(map(int,f['pi']))
    y=tuple(map(int,f['y']))
    x=(2,1)
    def inv(f):
        a,b=f
        return f if a==b or 4*a*a==b*b-d else (a,-b)
    both,t1=operation(d,x,pi)
    diff,t2=operation(d,inv(x),pi)
    bases=[inv(both),inv(pi),inv(diff),inv(x),None,x,diff,pi,both]
    l=int(f["ell"])
    r=pow(2,int(f["iterations"]),l)
    a,b=l,r
    codes=[]
    while a or b:
        u,v=digit(a,b),digit(b,a)
        codes.append((u+1)*3+v+1)
        a=(a-u)//2
        b=(b-v)//2
    codes+=[4]*(265-len(codes))
    assert len(codes)==265
    chunks=[]
    bit=264
    acc=(1,1)
    plan=None
    if counts is not None:
        acc,bit=tuple(map(int,start[0])),int(start[1])
        assert 0<=bit<=264 and start[4]==(None if bit==264 else [pair(both),pair(diff)])
        assert bit<264 or (acc==(1,1) and int(start[2])==l and int(start[3])==r)
        l,r=int(start[2]),int(start[3])
        plan=[int(n) for n in counts]
        assert plan and all(n>=1 for n in plan) and sum(plan)<=bit+1
    while bit>=0 and (plan is None or plan):
        ops=[t1,t2] if bit==264 else []
        top=bit
        take=plan.pop(0) if plan is not None else None
        start=[pair(acc),bit,str(l),str(r),None if bit==264 else [pair(both),pair(diff)]]
        while bit>=0 and (len(ops)+1+(codes[bit]!=4)<=cap if take is None else top-bit<take):
            code=codes[bit]
            acc,op=operation(d,acc,acc)
            ops.append(op)
            if code!=4:
                acc,op=operation(d,acc,bases[code])
                ops.append(op)
            l-=(code//3-1)*(1<<bit)
            r-=(code%3-1)*(1<<bit)
            bit-=1
        assert take is None or top-bit==take
        chunks.append(dict(start=start,out=[pair(acc),bit,str(l),str(r),[pair(both),pair(diff)]],ops=ops,codes=codes[bit+1:top+1][::-1]))
    assert bit>=0 or (acc==y and l==r==0)
    return chunks

def refine(hints, searches, helper):
    """Use a trusted local executable only on request. Keep all MR hints on error."""
    if not helper or not Path(helper).is_absolute():
        return
    import re
    import subprocess

    # Negative search entries store -candidate. The last entry is selected.
    work = [(width, i, -v) for width, (_, values) in searches.items()
            for i, v in enumerate(values[:-1]) if v < 0][:96]
    if not work:
        return
    try:
        result = subprocess.run(
            [helper, "4"], input=b"".join(b"%d\n" % n for _, _, n in work),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={},
            check=True, timeout=45,
        )
    except (OSError, subprocess.SubprocessError):
        return

    lines = result.stdout.splitlines()
    if len(lines) != len(work):
        return
    changes = []
    for (width, i, n), line in zip(work, lines):
        if line == b"0 mr":
            continue
        m = re.fullmatch(rb"([1-9][0-9]{0,308}) (pm1(-extra)?|ecm-\d+-\d+-[12])", line)
        if not m:
            return
        factor = int(m[1])
        if not 1 < factor < n or n % factor:
            return
        changes.append((width, i, str(factor)))
    for width, i, factor in changes:
        hints[width][i] = factor


if __name__=="__main__":
    if sys.argv[1:]!=["--split"]:
        raise SystemExit("usage: exponent.py --split < request.json")
    # stdin: {d, ell, y, pi, iterations, start, counts}; stdout: the chunks, in order.
    req=json.load(sys.stdin)
    print(json.dumps(chunks(req,34,req["start"],req["counts"])))
