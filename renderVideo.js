const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs').promises;
const fsExtra = require('fs-extra');
const {bundle} = require('@remotion/bundler');
const {getCompositions, renderMedia} = require('@remotion/renderer');

const router = express.Router();

const pathExists = async (targetPath) => {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
};

const findDirectoryNamed = async (startDir, targetName) => {
  if (!startDir) return null;

  let current = path.resolve(startDir);
  const {root} = path.parse(current);

  while (true) {
    if (path.basename(current) === targetName) {
      return current;
    }

    const siblingCandidate = path.join(current, targetName);
    if (await pathExists(siblingCandidate)) {
      return siblingCandidate;
    }

    if (current === root) {
      break;
    }

    current = path.dirname(current);
  }

  return null;
};

const detectProjectPaths = async () => {
  // When running from server folder, prioritize finding projects relative to server location
  const serverDir = path.resolve(__dirname);
  const serverProjectsDir = await findDirectoryNamed(serverDir, 'projects');
  
  // If we found projects directory relative to server, use it (most reliable when RUNNING_FROM_SERVER)
  if (serverProjectsDir) {
    const projectRoot = path.resolve(serverProjectsDir, '..');
    const publicDirCandidate = path.join(projectRoot, 'public');
    const publicDir = (await pathExists(publicDirCandidate)) ? publicDirCandidate : null;
    return {projectRoot, projectsDir: serverProjectsDir, publicDir};
  }

  // Fallback to original detection logic for other scenarios
  const candidates = [
    path.dirname(process.execPath),
    process.cwd(),
    serverDir,
    require.main?.filename ? path.dirname(require.main.filename) : null,
    path.resolve(process.cwd(), '..'),
  ].filter(Boolean);

  const seen = new Set();

  for (const candidate of candidates) {
    const normalized = path.resolve(candidate);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);

    const projectsDir = await findDirectoryNamed(normalized, 'projects');
    if (projectsDir) {
      const projectRoot = path.resolve(projectsDir, '..');
      const publicDirCandidate = path.join(projectRoot, 'public');
      const publicDir = (await pathExists(publicDirCandidate)) ? publicDirCandidate : null;
      return {projectRoot, projectsDir, publicDir};
    }
  }

  throw new Error(
    'Unable to locate the projects directory. Ensure the server runs inside the repository or alongside the projects folder.'
  );
};

const parseProcessReport = () => {
  if (!process.report || typeof process.report.getReport !== 'function') {
    return null;
  }

  try {
    const report = process.report.getReport();
    if (!report) {
      return null;
    }

    if (typeof report === 'string') {
      return JSON.parse(report);
    }

    return report;
  } catch {
    return null;
  }
};

const isMuslLibc = () => {
  if (process.platform !== 'linux') {
    return false;
  }

  const report = parseProcessReport();
  if (!report || !report.header) {
    return false;
  }

  return !report.header.glibcVersionRuntime;
};

const resolveCompositorSourceDir = () => {
  const platform = process.platform;
  const arch = process.arch;

  const requirePackageDir = (pkgName) => {
    try {
      return require(pkgName).dir;
    } catch (error) {
      throw new Error(`Required Remotion package "${pkgName}" is not available: ${error.message}`);
    }
  };

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return requirePackageDir('@remotion/compositor-darwin-arm64');
    }
    if (arch === 'x64') {
      return requirePackageDir('@remotion/compositor-darwin-x64');
    }
    throw new Error(`Unsupported macOS architecture: ${arch}`);
  }

  if (platform === 'win32') {
    if (arch === 'x64') {
      return requirePackageDir('@remotion/compositor-win32-x64-msvc');
    }
    throw new Error(`Unsupported Windows architecture: ${arch}`);
  }

  if (platform === 'linux') {
    const useMusl = isMuslLibc();
    if (arch === 'x64') {
      return requirePackageDir(
        useMusl ? '@remotion/compositor-linux-x64-musl' : '@remotion/compositor-linux-x64-gnu'
      );
    }
    if (arch === 'arm64') {
      return requirePackageDir(
        useMusl ? '@remotion/compositor-linux-arm64-musl' : '@remotion/compositor-linux-arm64-gnu'
      );
    }
    throw new Error(`Unsupported Linux architecture: ${arch}`);
  }

  throw new Error(`Unsupported platform: ${platform}`);
};

const IGNORABLE_RENDER_ERROR_PATTERNS = [
  /encodingerror/i,
  /source image cannot be decoded/i,
  /net::err_file_not_found/i,
  /err_file_not_found/i,
];

const stringifyError = (error) => {
  if (!error) {
    return '';
  }

  if (typeof error === 'string') {
    return error;
  }

  if (error instanceof Error) {
    return [error.message, error.stack].filter(Boolean).join('\n');
  }

  try {
    return JSON.stringify(error);
  } catch (jsonError) {
    return String(error);
  }
};

const isIgnorableRenderError = (error) => {
  const message = stringifyError(error);
  if (!message) {
    return false;
  }

  return IGNORABLE_RENDER_ERROR_PATTERNS.some((pattern) => pattern.test(message));
};

let cachedCompositorDir = null;
let compositorCleanupRegistered = false;

const registerCompositorCleanup = () => {
  if (compositorCleanupRegistered) {
    return;
  }

  process.once('exit', () => {
    if (cachedCompositorDir) {
      fsExtra.remove(cachedCompositorDir).catch(() => {});
    }
  });

  compositorCleanupRegistered = true;
};

const copyDirectory = async (src, dest) => {
  await fsExtra.ensureDir(dest);
  const entries = await fs.readdir(src, {withFileTypes: true});

  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (entry.isDirectory()) {
      await copyDirectory(srcPath, destPath);
    } else {
      await fsExtra.copyFile(srcPath, destPath);
    }
  }
};

const ensureRemotionBinaries = async () => {
  if (!process.pkg) {
    return null;
  }

  if (cachedCompositorDir) {
    return cachedCompositorDir;
  }

  try {
    const sourceDir = resolveCompositorSourceDir();
    const sourceExists = await fsExtra.pathExists(sourceDir);
    console.log('🔍 Remotion compositor source:', sourceDir, 'exists?', sourceExists);
    if (!sourceExists) {
      throw new Error(`Compositor binaries missing at ${sourceDir}`);
    }

    try {
      const entries = await fs.readdir(sourceDir);
      console.log('📄 Compositor source entries:', entries);
    } catch (err) {
      console.warn('⚠️ Unable to list compositor source directory:', err);
    }
    const tempBase = path.join(os.tmpdir(), 'remotion-compositor-');
    const tempDir = await fs.mkdtemp(tempBase);

    await copyDirectory(sourceDir, tempDir);
    cachedCompositorDir = tempDir;
    registerCompositorCleanup();
    console.log('🧰 Extracted Remotion compositor binaries to:', cachedCompositorDir);
    return cachedCompositorDir;
  } catch (error) {
    console.error('Failed to prepare Remotion binaries:', error);
    throw new Error('Unable to prepare Remotion compositor binaries when running from a packaged build.');
  }
};

// Test endpoint
router.get('/test', (req, res) => {
  res.json({ success: true, message: 'Render API is working' });
});

router.post('/render-video', async (req, res) => {
  const {
    projectId,
    projectName = 'Untitled Project',
    compositionId = 'MyVideo',
    props = {},
    fps = 30,
    width = 1920,
    height = 1080,
    durationInFrames = 900,
    hasTransparentVideos = false
  } = req.body;

  // Debug: Log incoming props
  console.log('[renderVideo] Incoming props:', JSON.stringify(props, null, 2));

  if (!projectId) {
    return res.status(400).json({
      success: false,
      error: 'projectId is required'
    });
  }

  let projectRoot;
  let projectsDir;
  let publicDir;
  let binariesDirectory = null;

  try {
    const detectedPaths = await detectProjectPaths();
    projectRoot = detectedPaths.projectRoot;
    projectsDir = detectedPaths.projectsDir;
    publicDir = detectedPaths.publicDir;
  } catch (error) {
    console.error('Failed to detect project paths:', error);
    return res.status(500).json({
      success: false,
      error: 'Unable to locate projects directory for rendering',
      details: error.message
    });
  }

  try {
    binariesDirectory = await ensureRemotionBinaries();
  } catch (error) {
    console.error('Failed to initialize Remotion compositor binaries:', error);
    return res.status(500).json({
      success: false,
      error: 'Unable to prepare Remotion compositor binaries',
      details: error.message
    });
  }

  console.log('📁 Detected project root:', projectRoot);
  console.log('🗂️ Using projects directory:', projectsDir);
  if (publicDir) {
    console.log('📂 Using public directory:', publicDir);
  } else {
    console.warn('⚠️ No public directory detected near projects folder. Static public assets will be unavailable.');
  }

  const outputDir = path.join(projectsDir, projectId, 'exports');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `${projectName}_${timestamp}.mp4`;
  const outputPath = path.join(outputDir, filename);
  const exportsJsonPath = path.join(outputDir, 'exports.json');

  try {
    await fs.mkdir(outputDir, { recursive: true });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'Failed to create output directory',
      details: err.message
    });
  }

  const normalizeVideoUrl = () => `/projects/${projectId}/exports/${filename}`;

  const finalizeExportRecord = async ({ hadWarnings = false, warningMessage = null } = {}) => {
    const stats = await fs.stat(outputPath);

    if (!stats || stats.size === 0) {
      throw new Error('Rendered video file is missing or empty.');
    }

    const fileSizeInBytes = stats.size;
    const duration = durationInFrames / fps;

    const exportMetadata = {
      id: Date.now().toString(),
      projectId,
      projectName,
      filename,
      videoUrl: normalizeVideoUrl(),
      serverVideoUrl: normalizeVideoUrl(),
      size: fileSizeInBytes,
      duration,
      settings: { width, height, fps },
      createdAt: new Date().toISOString(),
      status: 'completed',
      processingMethod: 'server',
    };

    if (hadWarnings && warningMessage) {
      exportMetadata.warnings = [warningMessage];
    }

    let exports = [];

    try {
      const existingData = await fs.readFile(exportsJsonPath, 'utf8');
      exports = JSON.parse(existingData);
      if (!Array.isArray(exports)) {
        exports = [];
      }
    } catch (readError) {
      exports = [];
    }

    exports.unshift(exportMetadata);

    try {
      await fs.writeFile(exportsJsonPath, JSON.stringify(exports, null, 2), 'utf8');
    } catch (writeError) {
      console.warn('Failed to save export metadata:', writeError.message);
    }

    return {
      fileSizeInBytes,
      exportMetadata,
      hadWarnings,
      warningMessage,
    };
  };

  const sendSuccessResponse = async ({ hadWarnings = false, warningMessage = null } = {}) => {
    const result = await finalizeExportRecord({ hadWarnings, warningMessage });
    const payload = {
      success: true,
      filename,
      videoUrl: result.exportMetadata.videoUrl,
      fileSize: result.fileSizeInBytes,
      message: hadWarnings
        ? 'Video rendered with minor warnings that were ignored.'
        : 'Video rendered successfully',
    };

    if (hadWarnings && warningMessage) {
      payload.warningIgnored = true;
      payload.warningMessage = warningMessage;
    }

    res.json(payload);
  };

  // Normalize asset paths to be relative to public/ folder for Remotion's staticFile()
  // Remotion expects paths like "projects/{projectId}/assets/{filename}"
  const resolveAssetPath = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(item => resolveAssetPath(item, depth + 1));

    const result = { ...obj };

    if (result.path && typeof result.path === 'string') {
      const originalPath = result.path;
      let assetPath = result.path;

      console.log(`[resolveAssetPath depth=${depth}] Original path: "${originalPath}"`);
      console.log(`[resolveAssetPath depth=${depth}] Is absolute? ${path.isAbsolute(assetPath)}`);

      // If it's an absolute filesystem path, extract the projects/... part
      if (path.isAbsolute(assetPath)) {
        console.log(`[resolveAssetPath depth=${depth}] Path is absolute, attempting to extract relative part`);
        // Extract path after "projects/"
        const projectsMatch = assetPath.match(/projects[/\\](.+)$/);
        if (projectsMatch) {
          assetPath = `projects/${projectsMatch[1].replace(/\\/g, '/')}`;
          console.log(`[resolveAssetPath depth=${depth}] Extracted relative path: "${assetPath}"`);
        } else {
          // If no projects/ in path, assume it's just the filename
          assetPath = path.basename(assetPath);
          console.log(`[resolveAssetPath depth=${depth}] No projects/ found, using basename: "${assetPath}"`);
        }
      }

      // Normalize the path
      assetPath = assetPath.replace(/\\/g, '/');

      // If already in correct format (starts with "projects/"), use as-is
      if (assetPath.startsWith('projects/')) {
        result.path = assetPath;
        console.log(`[resolveAssetPath depth=${depth}] Path starts with "projects/", using as-is: "${result.path}"`);
      }
      // If starts with projectId, prepend "projects/"
      else if (assetPath.startsWith(`${projectId}/`)) {
        result.path = `projects/${assetPath}`;
        console.log(`[resolveAssetPath depth=${depth}] Path starts with projectId, prepending "projects/": "${result.path}"`);
      }
      // If starts with "assets/", prepend project path
      else if (assetPath.startsWith('assets/')) {
        result.path = `projects/${projectId}/${assetPath}`;
        console.log(`[resolveAssetPath depth=${depth}] Path starts with "assets/", prepending project path: "${result.path}"`);
      }
      // Otherwise assume it's just a filename
      else {
        result.path = `projects/${projectId}/assets/${assetPath}`;
        console.log(`[resolveAssetPath depth=${depth}] Using filename, constructing full path: "${result.path}"`);
      }

      console.log(`[resolveAssetPath depth=${depth}] Final resolved path: "${result.path}"`);
    }

    // Recursively process nested objects
    Object.keys(result).forEach(key => {
      if (result[key] && typeof result[key] === 'object' && key !== 'path') {
        result[key] = resolveAssetPath(result[key], depth + 1);
      }
    });

    return result;
  };

  // Normalize image properties to ensure correct objectFit behavior
  const normalizeImageProperties = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(item => normalizeImageProperties(item, depth + 1));

    const result = { ...obj };

    // Check if this is an image clip
    const isImageClip = result.type === 'image' ||
                       (typeof result.mimeType === 'string' && result.mimeType.startsWith('image/'));

    if (isImageClip) {
      const hasBlurStyles = result.blurStyles && typeof result.blurStyles === 'object';

      console.log(`[normalizeImageProperties depth=${depth}] Processing image clip:`, {
        id: result.id,
        name: result.name,
        type: result.type,
        mimeType: result.mimeType,
        hasFit: result.fit !== undefined,
        hasBlurStyles: hasBlurStyles,
        blurStylesObjectFit: hasBlurStyles ? result.blurStyles.objectFit : undefined,
        currentFit: result.fit
      });

      if (hasBlurStyles) {
        // Images with blurStyles: Ensure objectFit is explicitly set in blurStyles
        // Default to 'cover' if not specified (stretches to fill)
        if (!result.blurStyles.objectFit) {
          result.blurStyles = { ...result.blurStyles, objectFit: 'cover' };
          console.log(`[normalizeImageProperties depth=${depth}] Set blurStyles.objectFit='cover' for image ${result.id}`);
        } else {
          console.log(`[normalizeImageProperties depth=${depth}] Using existing blurStyles.objectFit='${result.blurStyles.objectFit}' for image ${result.id}`);
        }
      } else {
        // Images without blurStyles: Use fit property for objectFit behavior
        // fit: false (or undefined) -> 'contain' (preserves aspect ratio)
        // fit: true -> 'cover' (fills container, may crop)
        if (result.fit === undefined) {
          result.fit = false; // Default to contain (preserve aspect ratio)
          console.log(`[normalizeImageProperties depth=${depth}] Set default fit=false (contain) for image ${result.id}`);
        } else {
          console.log(`[normalizeImageProperties depth=${depth}] Using existing fit=${result.fit} (${result.fit ? 'cover' : 'contain'}) for image ${result.id}`);
        }
      }

      // Ensure intrinsic dimensions are preserved if they exist
      if (result.intrinsicWidth !== undefined || result.intrinsicHeight !== undefined) {
        console.log(`[normalizeImageProperties depth=${depth}] Preserving intrinsic dimensions:`, {
          intrinsicWidth: result.intrinsicWidth,
          intrinsicHeight: result.intrinsicHeight
        });
      } else if (!hasBlurStyles) {
        // CRITICAL FIX: If no intrinsic dimensions and no blurStyles, force contain behavior
        // by marking the image to use 'half' rendering path which applies objectFit directly
        console.log(`[normalizeImageProperties depth=${depth}] WARNING: Image ${result.id} missing intrinsic dimensions! Forcing fit=false to prevent stretching.`);
        result.fit = false;
        // Add a flag to indicate this needs special handling
        result._needsContainFallback = true;
      }
    }

    // Recursively process nested objects and arrays (like tracks and clips)
    Object.keys(result).forEach(key => {
      if (result[key] && typeof result[key] === 'object') {
        result[key] = normalizeImageProperties(result[key], depth + 1);
      }
    });

    return result;
  };

  const compositionProps = normalizeImageProperties(resolveAssetPath({
    ...props,
    durationInFrames,
    fps,
    width,
    height
  }));

  // Debug: Log resolved paths
  console.log('[renderVideo] Resolved composition props:', JSON.stringify(compositionProps, null, 2));

  // Patch MyVideo.js to fix objectFit handling for images without intrinsic dimensions
  const patchMyVideoObjectFit = async () => {
    const myVideoPath = path.join(projectsDir, projectId, 'src', 'MyVideo.js');

    try {
      let content = await fs.readFile(myVideoPath, 'utf-8');

      // Check if patch is already applied
      if (content.includes('// PATCHED: objectFit fix')) {
        console.log('[renderVideo] MyVideo.js objectFit patch already applied');
        return;
      }

      // Find and replace the problematic objectFit: 'fill' line in image rendering
      // Look for the pattern where containerStyle is set with fitted dimensions
      // and imageStyle uses objectFit: 'fill'
      const oldPattern = /imageStyle = \{\s*\.\.\.imageStyle,\s*objectFit: 'fill',\s*\};/g;
      const newCode = `imageStyle = {
        ...imageStyle,
        objectFit: objectFitMode, // PATCHED: objectFit fix - use calculated mode instead of 'fill'
      };`;

      if (oldPattern.test(content)) {
        content = content.replace(oldPattern, newCode);
        await fs.writeFile(myVideoPath, content, 'utf-8');
        console.log('[renderVideo] Successfully patched MyVideo.js objectFit handling');
      } else {
        console.log('[renderVideo] MyVideo.js objectFit pattern not found - may already be fixed or different version');
      }
    } catch (error) {
      console.error('[renderVideo] Failed to patch MyVideo.js:', error);
      // Don't throw - rendering can still proceed
    }
  };

  await patchMyVideoObjectFit();

  let entryPoint = path.join(projectsDir, projectId, 'src', 'index.js');
  
  // When running from server folder, convert entryPoint to relative path from projectRoot
  // Note: publicDir should remain absolute as the bundler expects absolute paths for publicDir
  if (process.env.RUNNING_FROM_SERVER === 'true') {
    const relativeEntryPoint = path.relative(projectRoot, entryPoint);
    console.log(`[renderVideo] RUNNING_FROM_SERVER detected. Converting entryPoint from absolute "${entryPoint}" to relative "${relativeEntryPoint}"`);
    entryPoint = relativeEntryPoint;
    console.log(`[renderVideo] Keeping publicDir as absolute path: "${publicDir}"`);
  }
  
  let bundleLocation;

  try {
    const bundleOptions = {
      entryPoint,
      ignoreRegisterRootWarning: true,
      onProgress: () => {},
    };

    if (publicDir) {
      bundleOptions.publicDir = publicDir;
    }

    // When running from server folder, change working directory to projectRoot
    // so that relative paths resolve correctly
    const originalCwd = process.cwd();
    if (process.env.RUNNING_FROM_SERVER === 'true') {
      process.chdir(projectRoot);
      console.log(`[renderVideo] Changed working directory to projectRoot: ${projectRoot}`);
    }

    try {
      bundleLocation = await bundle(bundleOptions);
    } finally {
      // Restore original working directory
      if (process.env.RUNNING_FROM_SERVER === 'true') {
        process.chdir(originalCwd);
        console.log(`[renderVideo] Restored working directory to: ${originalCwd}`);
      }
    }

    const compositions = await getCompositions(bundleLocation, {
      inputProps: compositionProps,
      binariesDirectory: binariesDirectory ?? undefined,
    });

    const composition = compositions.find((c) => c.id === compositionId);
    if (!composition) {
      throw new Error(`Composition with id "${compositionId}" not found.`);
    }

    const compositionWithOverrides = {
      ...composition,
      durationInFrames,
      fps,
      height,
      width,
    };

    await renderMedia({
      composition: compositionWithOverrides,
      serveUrl: bundleLocation,
      codec: hasTransparentVideos ? 'vp8' : 'h264',
      outputLocation: outputPath,
      inputProps: compositionProps,
      binariesDirectory: binariesDirectory ?? undefined,
      crf: 18,
      concurrency: 2,
      frameRange: [0, Math.max(0, durationInFrames - 1)],
      logLevel: 'info',
      pixelFormat: hasTransparentVideos ? 'yuva420p' : 'yuv420p',
      envVariables: {
        REMOTION_ENABLE_CHROMA_KEY: 'true',
      },
      chromiumOptions: {
        gl: 'angle',
        disableWebSecurity: true,
        allowInsecureLocalhost: true,
      },
      puppeteerLaunchOptions: {
        args: [
          '--enable-gpu',
          '--ignore-gpu-blocklist',
          '--enable-webgl',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--use-angle=egl',
          '--use-gl=egl',
          '--disable-software-rasterizer',
          '--disable-features=IsolateOrigins,site-per-process',
          '--allow-insecure-localhost',
        ],
      },
    });

    await sendSuccessResponse();

  } catch (error) {
    if (isIgnorableRenderError(error)) {
      const warningMessage = error instanceof Error ? error.message : 'Non-fatal rendering warning';
      console.warn('Render hit a known ignorable error. Attempting to finalize export anyway:', warningMessage);

      try {
        await sendSuccessResponse({ hadWarnings: true, warningMessage });
        console.warn('Successfully finalized export despite renderer warning.');
        return;
      } catch (fallbackError) {
        console.error('Failed to finalize export after ignorable render error:', fallbackError);
      }
    }

    console.error('Render error:', error);
    res.status(500).json({
      success: false,
      error: 'Render failed',
      details: error.message
    });
  } finally {
    if (bundleLocation) {
      try {
        await fs.rm(bundleLocation, {recursive: true, force: true});
      } catch (err) {
        // Ignore cleanup errors
      }
    }
  }

});

module.exports = router;
