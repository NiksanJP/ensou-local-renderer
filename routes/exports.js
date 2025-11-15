const express = require('express');
const fs = require('fs-extra');
const path = require('path');

const router = express.Router();

const ensureArray = (value) => (Array.isArray(value) ? value : []);

const resolveExportFilePath = (exportEntry) => {
  if (!exportEntry?.projectId || !exportEntry?.filename) {
    return null;
  }

  return path.join(
    process.cwd(),
    'projects',
    String(exportEntry.projectId),
    'exports',
    exportEntry.filename
  );
};

const coerceCompletedStatusIfFileExists = async (exportEntry) => {
  if (!exportEntry || exportEntry.status === 'completed') {
    return exportEntry;
  }

  const candidatePath = resolveExportFilePath(exportEntry);
  if (!candidatePath) {
    return exportEntry;
  }

  try {
    const stats = await fs.stat(candidatePath);
    if (stats && stats.size > 0) {
      return {
        ...exportEntry,
        status: 'completed',
        size: exportEntry.size || stats.size,
      };
    }
  } catch (error) {
    // File missing - keep original status
  }

  return exportEntry;
};

const getExportsFilePath = (projectId) => {
  if (!projectId) {
    throw new Error('projectId is required');
  }
  return path.join(process.cwd(), 'projects', projectId, 'exports', 'exports.json');
};

// Load exports from project's exports.json
router.get('/exports', async (req, res) => {
  try {
    const { projectId } = req.query;
    
    if (!projectId) {
      return res.status(400).json({ 
        success: false, 
        error: 'projectId query parameter is required' 
      });
    }

    const exportsFile = getExportsFilePath(projectId);
    console.log('Loading exports from:', exportsFile);
    
    if (await fs.pathExists(exportsFile)) {
      const storedExports = await fs.readJson(exportsFile);
      const normalized = ensureArray(storedExports);

      let statusCorrected = false;
      const resolvedExports = await Promise.all(
        normalized.map(async (exportEntry) => {
          const resolved = await coerceCompletedStatusIfFileExists(exportEntry);
          if (resolved.status !== exportEntry.status) {
            statusCorrected = true;
          }
          return resolved;
        })
      );

      if (statusCorrected) {
        try {
          await fs.writeJson(exportsFile, resolvedExports, { spaces: 2 });
        } catch (persistError) {
          console.warn('Failed to persist corrected export statuses:', persistError);
        }
      }

      res.json({ success: true, exports: resolvedExports });
    } else {
      res.json({ success: true, exports: [] });
    }
  } catch (error) {
    console.error('Error loading exports:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Save export to project's exports.json
router.post('/exports', async (req, res) => {
  try {
    const { export: exportData, projectId } = req.body;
    
    if (!exportData) {
      console.error('No export data provided');
      return res.status(400).json({ success: false, error: 'Export data is required' });
    }

    const projectIdToUse = projectId || exportData.projectId;
    if (!projectIdToUse) {
      return res.status(400).json({ 
        success: false, 
        error: 'projectId is required in request body or export data' 
      });
    }
    
    const exportsFile = getExportsFilePath(projectIdToUse);
    const exportsDir = path.dirname(exportsFile);
    
    let exports = [];
    
    // Load existing exports
    if (await fs.pathExists(exportsFile)) {
      try {
        exports = await fs.readJson(exportsFile);
      } catch (error) {
        console.warn('Could not read existing exports file:', error);
        exports = [];
      }
    }
    
    // Ensure exports directory exists
    await fs.ensureDir(exportsDir);
    
    const normalizedExport = {
      id: exportData.id || Date.now().toString(),
      ...exportData,
      projectId: exportData.projectId || projectIdToUse,
    };

    if (!normalizedExport.status) {
      normalizedExport.status = 'completed';
    }

    // Add new export to the beginning
    exports.unshift(normalizedExport);
    
    // Save updated exports
    await fs.writeJson(exportsFile, exports, { spaces: 2 });
    
    res.json({ success: true });
  } catch (error) {
    console.error('Error saving export:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Delete export from project's exports.json
router.delete('/exports/:exportId', async (req, res) => {
  try {
    const { exportId } = req.params;
    const { projectId } = req.query;
    
    if (!projectId) {
      return res.status(400).json({ 
        success: false, 
        error: 'projectId query parameter is required' 
      });
    }

    const exportsFile = getExportsFilePath(projectId);
    
    if (!(await fs.pathExists(exportsFile))) {
      return res.status(404).json({ success: false, error: 'No exports found' });
    }
    
    let exports = await fs.readJson(exportsFile);
    const originalLength = exports.length;
    
    // Filter out the export with matching ID
    exports = exports.filter(exp => String(exp.id) !== String(exportId));
    
    if (exports.length === originalLength) {
      return res.status(404).json({ success: false, error: 'Export not found' });
    }
    
    // Save updated exports
    await fs.writeJson(exportsFile, exports, { spaces: 2 });
    
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting export:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
