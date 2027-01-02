// The same attack on servers that see a save up to 5 s late
process.env.LATE = '5000'
await import('./attack.ts')
export {}
