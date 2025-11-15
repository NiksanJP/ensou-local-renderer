const path = require('path');
const fs = require('fs');
const os = require('os');

/**
 * Setup esbuild binary for pkg-packaged applications.
 * Extracts the esbuild binary from the snapshot filesystem to a real location
 * where it can be executed.
 */
async function setupEsbuildForPkg() {
  // Only needed when running from pkg snapshot
  if (!process.pkg) {
    return;
  }

  const platform = os.platform();
  const arch = os.arch();

  // Map Node.js platform/arch to esbuild package names
  const platformMap = {
    'darwin': {
      'x64': 'darwin-x64',
      'arm64': 'darwin-arm64',
    },
    'linux': {
      'x64': 'linux-x64',
      'arm64': 'linux-arm64',
      'arm': 'linux-arm',
    },
    'win32': {
      'x64': 'win32-x64',
    },
  };

  const esbuildPlatform = platformMap[platform]?.[arch];
  if (!esbuildPlatform) {
    console.warn(`[esbuild-setup] Unsupported platform: ${platform}-${arch}`);
    return;
  }

  // Path to esbuild binary in snapshot
  const binaryName = platform === 'win32' ? 'esbuild.exe' : 'esbuild';
  const snapshotBinaryPath = path.join(
    __dirname,
    'node_modules',
    '@esbuild',
    esbuildPlatform,
    'bin',
    binaryName
  );

  // Extract to a temp directory
  const extractDir = path.join(os.tmpdir(), 'myremotioneditor-esbuild', esbuildPlatform);
  const extractedBinaryPath = path.join(extractDir, binaryName);

  try {
    // Check if already extracted and valid
    if (fs.existsSync(extractedBinaryPath)) {
      const stats = fs.statSync(extractedBinaryPath);
      if (stats.size > 0) {
        console.log(`[esbuild-setup] Using existing esbuild binary at ${extractedBinaryPath}`);
        process.env.ESBUILD_BINARY_PATH = extractedBinaryPath;
        return;
      }
    }

    // Create extract directory
    fs.mkdirSync(extractDir, { recursive: true });

    // Read from snapshot and write to real filesystem
    console.log(`[esbuild-setup] Extracting esbuild binary from snapshot...`);
    const binaryData = fs.readFileSync(snapshotBinaryPath);
    fs.writeFileSync(extractedBinaryPath, binaryData);

    // Make executable on Unix-like systems
    if (platform !== 'win32') {
      fs.chmodSync(extractedBinaryPath, 0o755);
    }

    console.log(`[esbuild-setup] Extracted esbuild binary to ${extractedBinaryPath}`);

    // Set environment variable for esbuild to use this binary
    process.env.ESBUILD_BINARY_PATH = extractedBinaryPath;

  } catch (error) {
    console.error(`[esbuild-setup] Failed to setup esbuild binary:`, error);
    throw error;
  }
}

module.exports = { setupEsbuildForPkg };
