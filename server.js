// Polyfill for util.isNullOrUndefined (removed in Node.js 12+)
// Required for pngjs compatibility with Node.js v22+
// MUST be loaded before any modules that depend on pngjs
const util = require('util');
if (!util.isNullOrUndefined) {
  util.isNullOrUndefined = function(arg) {
    return arg === null || arg === undefined;
  };
}

// Setup esbuild binary for pkg-packaged applications
// This must happen before any Remotion bundler code is loaded
const { setupEsbuildForPkg } = require('./esbuild-setup');
if (process.pkg) {
  console.log('🔧 Setting up esbuild for packaged application...');
  try {
    setupEsbuildForPkg();
  } catch (error) {
    console.error('❌ Failed to setup esbuild:', error);
  }
}

let bundledFfmpegPath;
try {
  bundledFfmpegPath = require('ffmpeg-static');
} catch (error) {
  console.warn(
    '⚠️  Could not load bundled ffmpeg (`ffmpeg-static`). Ensure ffmpeg is available on PATH if rendering fails.',
    error
  );
}

if (bundledFfmpegPath && !process.env.FFMPEG_PATH) {
  process.env.FFMPEG_PATH = bundledFfmpegPath;
  console.log(`✅ Bundled ffmpeg will be used (${bundledFfmpegPath})`);
}

require('dotenv').config();

// Configure logging
console.log('🚀 Starting MyRemotionEditor Server...');
console.log('📅 Server started at:', new Date().toISOString());
console.log('🌍 Environment:', process.env.NODE_ENV || 'development');

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs-extra');
const { exec, spawn } = require('child_process');
const { promisify } = require('util');
const localtunnel = require('localtunnel');
const renderVideoRouter = require('./renderVideo');
const { parseFile } = require('music-metadata');

const execAsync = promisify(exec);

const RENDERER_STORAGE_KEY = process.env.RENDERER_STORAGE_KEY || 'remotion-renderer-url';
const SHOULD_AUTO_OPEN_READY_PAGE = process.env.RENDERER_AUTO_OPEN !== 'false';

let activeRendererTunnel = null;

/**
 * Robust browser opening function with multiple fallback strategies
 * Works reliably in both development and pkg-packaged environments
 */
const openBrowser = async (url) => {
  const platform = process.platform;

  // Strategy 1: Try native OS command first (most reliable in packaged apps)
  try {
    let command;

    if (platform === 'darwin') {
      command = `open "${url}"`;
    } else if (platform === 'win32') {
      command = `start "" "${url}"`;
    } else {
      // Linux/Unix
      command = `xdg-open "${url}"`;
    }

    await execAsync(command);
    console.log('🪟 Renderer ready page opened in browser (native command)');
    return true;
  } catch (nativeError) {
    console.warn('⚠️ Native open command failed:', nativeError.message);
  }

  // Strategy 2: Try the npm 'open' module (ESM import)
  try {
    const { default: open } = await import('open');
    await open(url, { wait: false });
    console.log('🪟 Renderer ready page opened in browser (open module)');
    return true;
  } catch (openModuleError) {
    console.warn('⚠️ Open module failed:', openModuleError.message);
  }

  // Strategy 3: Try requiring 'open' as CommonJS (fallback for pkg)
  try {
    const open = require('open');
    await open(url, { wait: false });
    console.log('🪟 Renderer ready page opened in browser (open require)');
    return true;
  } catch (requireError) {
    console.warn('⚠️ Open require failed:', requireError.message);
  }

  // All strategies failed
  return false;
};

const cleanupRendererTunnel = async () => {
  if (!activeRendererTunnel) {
    return;
  }

  try {
    await activeRendererTunnel.close();
    console.log('🛑 Renderer tunnel closed');
  } catch (error) {
    console.error('Failed to close renderer tunnel:', error);
  } finally {
    activeRendererTunnel = null;
  }
};

const startRendererTunnel = async (port) => {
  if (process.env.DISABLE_RENDERER_TUNNEL === '1') {
    console.log('⚠️ Renderer tunnel disabled via DISABLE_RENDERER_TUNNEL=1');
    return;
  }

  try {
    const tunnelOptions = {
      port,
    };

    if (process.env.RENDERER_TUNNEL_SUBDOMAIN) {
      tunnelOptions.subdomain = process.env.RENDERER_TUNNEL_SUBDOMAIN;
    }

    const tunnel = await localtunnel(tunnelOptions);
    activeRendererTunnel = tunnel;

    const publicUrl = (tunnel.url || '').replace(/\/$/, '');
    console.log('🌐 Renderer public URL:', publicUrl);

    if (SHOULD_AUTO_OPEN_READY_PAGE) {
      try {
        // Construct the beautiful renderer-ready UI page URL
        const readyPageUrl = `http://localhost:${port}/renderer/renderer-ready.html?rendererUrl=${encodeURIComponent(publicUrl)}&rendererStorageKey=${encodeURIComponent(RENDERER_STORAGE_KEY)}`;

        console.log('✨ Renderer ready page available at:', readyPageUrl);

        // Try to open the page in the default browser using robust method
        const opened = await openBrowser(readyPageUrl);

        if (!opened) {
          // If all methods fail, provide a helpful message
          console.log('');
          console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
          console.log('📋 Unable to automatically open browser. Please manually open:');
          console.log(`   ${readyPageUrl}`);
          console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
          console.log('');
        }
      } catch (error) {
        console.error('Failed to prepare renderer ready page:', error);
      }
    } else {
      console.log(
        'ℹ️ Renderer ready page auto-open disabled. Set RENDERER_AUTO_OPEN=true to enable.'
      );
    }

    tunnel.on('close', () => {
      console.log('⚠️ Renderer tunnel connection closed');
    });
  } catch (error) {
    console.error('Failed to establish renderer tunnel:', error);
  }
};

const registerRendererTunnelCleanup = () => {
  const gracefulShutdown = async (signal) => {
    console.log(`${signal} received. Cleaning up renderer tunnel...`);
    await cleanupRendererTunnel();
    process.exit(0);
  };

  process.once('SIGINT', () => {
    gracefulShutdown('SIGINT');
  });

  process.once('SIGTERM', () => {
    gracefulShutdown('SIGTERM');
  });

  process.once('exit', () => {
    if (activeRendererTunnel) {
      activeRendererTunnel.close();
    }
  });

  process.once('uncaughtException', async (error) => {
    console.error('Unhandled exception:', error);
    await cleanupRendererTunnel();
    process.exit(1);
  });

  process.once('unhandledRejection', async (error) => {
    console.error('Unhandled rejection:', error);
    await cleanupRendererTunnel();
  });
};

registerRendererTunnelCleanup();

// Import route modules
const exportsRouter = require('./routes/exports');

const app = express();
const PORT = 3001;

// Configure CORS to allow all origins and methods for public access
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'bypass-tunnel-reminder', 'User-Agent'],
  credentials: false
}));

// Request logging middleware
app.use((req, res, next) => {
  // Skip logging for project asset requests (matches /api/projects/{projectId}/assets)
  if (req.method === 'GET' && /^\/api\/projects\/[^/]+\/assets/.test(req.path)) {
    return next();
  }

  next();
});

// Increase payload limit to handle compressed images (50MB limit)
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

const addStaticCorsHeaders = (res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
};

const staticWithCors = (relativePath) => {
  return express.static(path.join(process.cwd(), relativePath), {
    setHeaders: addStaticCorsHeaders,
  });
};

// Serve public assets (used by Remotion staticFile paths)
app.use('/public', staticWithCors('public'));

// Serve static files from projects directory
app.use('/projects', staticWithCors('projects'));

// Serve exported videos
app.use('/exports', staticWithCors('exports'));

// Serve renderer-ready UI page
app.use('/renderer', express.static(path.join(__dirname, 'public')));

// Use route modules
app.use('/api', exportsRouter);

// Video analysis with Gemini AI (Legacy endpoint - kept for backward compatibility)
app.post('/api/projects/:id/analyze-video', express.json({ limit: '50mb' }), async (req, res) => {
  try {
    const { videoId, videoName, videoMimeType, videoData, instructions } = req.body;
    const projectId = req.params.id;

    if (!videoId || !videoName || !videoData) {
      return res.status(400).json({
        success: false,
        error: 'videoId, videoName, and videoData are required'
      });
    }

    // Import Gemini AI
    const { GoogleGenerativeAI } = require('@google/generative-ai');

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(400).json({
        success: false,
        error: 'GEMINI_API_KEY environment variable is not set'
      });
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-pro' });

    // Convert base64 data to buffer
    const videoBuffer = Buffer.from(videoData, 'base64');

    const file = {
      inlineData: {
        data: videoBuffer.toString('base64'),
        mimeType: videoMimeType || 'video/mp4'
      }
    };

    const defaultInstructions = instructions || 'Analyze this video and provide insights about its content, visual elements, and any notable features.';
    const result = await model.generateContent([defaultInstructions, file]);
    const response = await result.response;
    const analysis = response.text();

    res.json({
      success: true,
      analysis,
      videoId,
      videoName
    });
  } catch (error) {
    console.error('Video analysis error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to analyze video'
    });
  }
});

// Extract audio metadata and album art
app.post('/api/audio/metadata', async (req, res) => {
  try {
    const { audioPath, projectId } = req.body;

    if (!audioPath || !projectId) {
      return res.status(400).json({ 
        success: false, 
        error: 'audioPath and projectId are required' 
      });
    }

    const fullPath = path.join(process.cwd(), audioPath);

    if (!(await fs.pathExists(fullPath))) {
      return res.status(404).json({ 
        success: false, 
        error: 'Audio file not found' 
      });
    }

    // Parse audio metadata
    const metadata = await parseFile(fullPath);
    
    let albumArtUrl = null;
    let albumArtPath = null;

    // Extract album art if present
    if (metadata.common.picture && metadata.common.picture.length > 0) {
      const picture = metadata.common.picture[0];
      const albumArtDir = path.join(process.cwd(), 'projects', projectId, 'assets', 'album-art');
      const publicAlbumArtDir = path.join(process.cwd(), 'public', 'projects', projectId, 'assets', 'album-art');
      
      await fs.ensureDir(albumArtDir);
      await fs.ensureDir(publicAlbumArtDir);

      const fileName = path.basename(audioPath, path.extname(audioPath));
      const albumArtFileName = `${fileName}.jpg`;
      albumArtPath = path.join(albumArtDir, albumArtFileName);
      const publicAlbumArtPath = path.join(publicAlbumArtDir, albumArtFileName);

      // Save album art
      await fs.writeFile(albumArtPath, picture.data);
      await fs.copy(albumArtPath, publicAlbumArtPath);

      albumArtUrl = `http://localhost:3001/projects/${projectId}/assets/album-art/${albumArtFileName}`;
    }

    res.json({
      success: true,
      metadata: {
        duration: metadata.format.duration,
        title: metadata.common.title,
        artist: metadata.common.artist,
        album: metadata.common.album,
        year: metadata.common.year,
        genre: metadata.common.genre,
        albumArtUrl,
        albumArtPath
      }
    });

  } catch (error) {
    console.error('Error extracting audio metadata:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

// Use render video router
app.use('/api/render', renderVideoRouter);

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    success: true,
    message: 'Server is running',
    timestamp: new Date().toISOString()
  });
});

// Get active renderer tunnel URL
app.get('/api/renderer/url', (req, res) => {
  if (!activeRendererTunnel || !activeRendererTunnel.url) {
    return res.json({
      success: false,
      error: 'No active renderer tunnel',
      url: null
    });
  }

  const publicUrl = (activeRendererTunnel.url || '').replace(/\/$/, '');
  res.json({
    success: true,
    url: publicUrl,
    storageKey: RENDERER_STORAGE_KEY
  });
});

// System update endpoints
app.get('/api/system/check-updates', async (req, res) => {
  try {
    // First check if we're in a git repository
    try {
      await execAsync('git rev-parse --git-dir');
    } catch (gitCheckError) {
      // Not a git repository - this is expected in some deployments
      return res.json({
        success: true,
        hasUpdates: false,
        commitsBehind: 0,
        message: 'Not a git repository'
      });
    }

    // Fetch latest changes from origin
    await execAsync('git fetch origin');

    // Check how many commits behind we are
    const { stdout: commitsBehind } = await execAsync('git rev-list HEAD..origin/main --count');
    const commitsCount = parseInt(commitsBehind.trim(), 10);

    const hasUpdates = commitsCount > 0;

    res.json({
      success: true,
      hasUpdates,
      commitsBehind: commitsCount
    });
  } catch (error) {
    console.error('❌ Error checking for updates:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to check for updates',
      hasUpdates: false,
      commitsBehind: 0
    });
  }
});

app.post('/api/system/update', async (req, res) => {
  try {
    console.log('🔄 Starting system update...');
    
    // Pull latest changes
    const { stdout, stderr } = await execAsync('git pull origin main');
    if (stderr) console.log('⚠️ Git pull warnings:', stderr);
    
    console.log('✅ Update completed successfully');
    
    // Send response before restarting
    res.json({
      success: true,
      message: 'Update completed successfully. Server will restart...',
      output: stdout
    });
    
    // Give a moment for the response to be sent, then restart with Bun start
    setTimeout(() => {
      console.log('🔄 Restarting server with bun run start...');
      // Use spawn to start bun run start in the background
      const npmProcess = spawn('bun', ['run', 'start'], {
        detached: true,
        stdio: 'inherit',
        cwd: process.cwd()
      });
      
      // Unref the process so it can run independently
      npmProcess.unref();
      
      // Exit current process
      process.exit(0);
    }, 1000);
    
  } catch (error) {
    console.error('❌ Error during update:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to update system',
      details: error.message
    });
  }
});

// 404 handler - MUST be after all route registrations
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint not found'
  });
});

// Error handling middleware - MUST be last
app.use((error, req, res, next) => {
  console.error('Unhandled error:', error);
  res.status(500).json({
    success: false,
    error: error.message || 'Internal server error'
  });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Health check endpoint: http://localhost:${PORT}/api/health`);
  startRendererTunnel(PORT).catch((error) => {
    console.error('Renderer tunnel startup failed:', error);
  });
});
