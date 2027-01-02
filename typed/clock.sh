# The clock is everybody's: one at a time
for k in next-client vite-react vite-react18 tanstack; do d=$(ls -d "$RUNNER_TEMP"/r/*-$k | head -1); echo "== clock:$k"; timeout -k 5 300 bun --preload ./tests/electron-stand-in.ts typed/clock.ts "$d" $k 1 7 2>&1 | cut -c1-3000; done
bash typed/disk.sh
