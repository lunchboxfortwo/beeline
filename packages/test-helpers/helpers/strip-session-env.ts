import { stripInheritedBeelineEnv } from './helper.js';

// Run before any test file or child process starts so live Beeline agent
// session settings (for example grant-runner endpoints) never leak into tests.
stripInheritedBeelineEnv(process.env);
