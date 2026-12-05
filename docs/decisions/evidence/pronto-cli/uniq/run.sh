#!/bin/sh
set -e
cd /bench
gcc -O2 -o gen gen.c && ./gen > /tmp/in.txt
gcc -O2 -o uniq_c uniq.c
asc uniq.ts -O3 --runtime stub --noAssert --use abort= --initialMemory 96 --enable bulk-memory -o uniq.wasm
echo "== imports of uniq.wasm (must be none):"; wasm-objdump -x -j Import uniq.wasm | grep -E "func|memory|global|table" || echo "  (none)"
wasm2c uniq.wasm -o uniq_wasm.c
RT=$(dirname $(find / -name wasm-rt-impl.c 2>/dev/null | head -1))
gcc -O2 -I. -I$RT -o uniq_w2c host.c uniq_wasm.c $RT/wasm-rt-impl.c $(ls $RT/wasm-rt-mem-impl.c 2>/dev/null) -lm
ls -l /tmp/in.txt uniq_c uniq_w2c | awk '{print $5, $9}'
uniq -c < /tmp/in.txt > /tmp/gnu.out
for impl in uniq_c uniq_w2c; do ./$impl < /tmp/in.txt > /tmp/$impl.out; cmp /tmp/gnu.out /tmp/$impl.out && echo "$impl output identical to GNU"; done
qjs --std -m uniq.js < /tmp/in.txt > /tmp/qjs.out; cmp /tmp/gnu.out /tmp/qjs.out && echo "quickjs output identical to GNU"
echo "== timings (best of 3, seconds wall)"
best() { b=999; for i in 1 2 3; do s=$(date +%s.%N); "$@" < /tmp/in.txt > /dev/null; e=$(date +%s.%N); t=$(echo "$e - $s" | bc); b=$(echo "if ($t < $b) $t else $b" | bc); done; echo "$b"; }
echo "cat (I/O floor)  $(best cat)"
echo "GNU uniq -c      $(best uniq -c)"
echo "plain C          $(best ./uniq_c)"
echo "AS->wasm2c       $(best ./uniq_w2c)"
echo "QuickJS          $(best qjs --std -m uniq.js)"
