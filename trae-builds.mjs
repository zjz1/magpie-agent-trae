export const VERIFIED_BUILDS = {
  '3.4.18': { harness: '11b4c76ac34c31a93a5bf4992444e4c406cfd293dcefd89a73d11801841dcb48', legacy: '62f6a4e43c778a8114d0b77073d8425c9bd855ffeb815ba1946d0357c133448d' },
  '3.4.20': { harness: 'b6ba131bd7aa2286313be04fbdc3ba02ede98496c88e227d5f627c806569044d', legacy: '522dade20f33bf10c77fdadef7e1fff90755c461b4eb52c5ebbfee000f485677' },
  '3.4.24': { harness: '1d5897c2d6ca88c9a7968f49d91af73b41b38812f4f2fd7f31e7d1d64a1b58ce', legacy: '72c7c2f463bf0bd76550b0e2cfe61e63de90959a5ab740b99d97d1dfe8b6d24c' },
  '3.4.25': { harness: 'a9e4a782ecea6491dc3c5bbf4e039dc8de41bc72d8633fa07b8c1cacec5a6860', legacy: '403facd565f94bcba2db505e6527dbfb243f02fc524fcf3cb1d1b232d00245a8' },
  '3.4.28': { harness: '3710e49f792acf130f3ea2fa87a2b9c922c9bd722965fa771e0661a849f3fadd', legacy: 'bda58986bba58af565e347633ec6b1af3e492d2c89bb817588ad7671fffbabad' },
  '3.4.33': { harness: 'f3e109c2ac1236454c61aa994667cba8fbd6367982938acec7efb24c5e75c703', legacy: null },
  '3.4.36': { harness: '4be7b5e25bcbf47f005a7feb2d78652c08a51a981761285c800c064ba8a48937', legacy: null },
  '3.4.20-darwin': { harness: '5fb006899278fc9541f1df966762372b413d5b799dab55cdb0dd89e535bfdb37', legacy: 'e819bda4c750dd4d42127ba853e8a2902f18159a876ce67daaab8c8834abbb67' },
  '3.4.28-darwin': { harness: '5e8ee7ccac4d1eed73d5169fb1c645054b21c3fd2fc97c74e0d87ce3ad596295', legacy: '9741c8d1291abd8d141dd349969bdc40f2935e2fab2dcafc539b90d85310d035' },
  '3.4.32-darwin': { harness: 'cde5d8235a9e06cac7701fc3237b20c05c7c47ab52d53a63dc90642541554b34', legacy: null },
};

export const CANDIDATE_BUILDS = {};

export function buildKey(platform, version) {
  return `${version}${platform === 'darwin' ? '-darwin' : ''}`;
}

export function verifiedBuild(platform, version) {
  return Object.hasOwn(VERIFIED_BUILDS, buildKey(platform, version)) ? VERIFIED_BUILDS[buildKey(platform, version)] : null;
}

export function candidateBuild(platform, version) {
  return Object.hasOwn(CANDIDATE_BUILDS, buildKey(platform, version)) ? CANDIDATE_BUILDS[buildKey(platform, version)] : null;
}
