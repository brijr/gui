mkdir -p typed/nohas && cp -r src typed/nohas/ && sed -i 's/if (blank.length > 0 \&\& has(fd, all))/if (blank.length > 0)/' typed/nohas/src/main/text-edit.ts
bun --preload ./tests/electron-stand-in.ts typed/hammer.ts 90 typed/old/src src typed/nohas/src
