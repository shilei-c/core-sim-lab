'use strict';
// Minimal Keccak-256 (Ethereum variant) implementation
const RC = [0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n];
const R = [[0,36,3,41,18],[1,44,10,45,2],[62,6,43,15,61],[28,55,25,21,56],[27,20,39,8,14]];
const MASK = (1n << 64n) - 1n;
const rotl = (x, n) => ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK;
function keccakF(A) {
  for (let round = 0; round < 24; round++) {
    const C = Array.from({length:5}, (_,x) => A[x] ^ A[x+5] ^ A[x+10] ^ A[x+15] ^ A[x+20]);
    const D = Array.from({length:5}, (_,x) => C[(x+4)%5] ^ rotl(C[(x+1)%5], 1));
    for (let x=0;x<5;x++) for (let y=0;y<5;y++) A[x+5*y] ^= D[x];
    const B = new Array(25).fill(0n);
    for (let x=0;x<5;x++) for (let y=0;y<5;y++) B[y+5*((2*x+3*y)%5)] = rotl(A[x+5*y], R[x][y]);
    for (let x=0;x<5;x++) for (let y=0;y<5;y++) A[x+5*y] = B[x+5*y] ^ ((~B[(x+1)%5+5*y] & MASK) & B[(x+2)%5+5*y]);
    A[0] ^= RC[round];
  }
}
function keccak256(buf) {
  const rate = 136;
  const padded = Array.from(buf);
  padded.push(0x01);
  while (padded.length % rate !== rate - 1) padded.push(0x00);
  padded.push(0x80);
  for (let i = 0; i < padded.length; i++) padded[i] = BigInt(padded[i]);
  const A = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let b = 0; b < 8; b++) lane |= padded[off + i * 8 + b] << BigInt(8 * b);
      A[i] ^= lane;
    }
    keccakF(A);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(A[i], i * 8);
  return out;
}
function selector(sig) { return keccak256(Buffer.from(sig, 'utf8')).subarray(0, 4).toString('hex'); }
if (require.main === module) {
  console.log('transfer(address,uint256)=', selector('transfer(address,uint256)'), '(expect a9059cbb)');
  console.log('validatorCount()=', selector('validatorCount()'));
  console.log('getWorkingValidators()=', selector('getWorkingValidators()'));
}
module.exports = { keccak256, selector };
