const express = require("express");
const router = express.Router();
const fs = require("fs-extra");
const path = require("path");
const { exec } = require("child_process");
const os = require("os");
const authMiddleware = require("../../../middleware/authMiddleware");
const adminMiddleware = require("../../../middleware/adminMiddleware");

// Security Configuration: Restricted to the TiketQ root directory
// This is /Users/azfaturrahman/Projects/tiketq in local, 
// and will be /home/ubuntu/tiketq globally.
const ROOT_DIR = path.resolve(__dirname, "../../../../../"); 

const ALLOWED_COMMANDS = {
  "git-pull": "git pull",
  "git-restore": "git restore .",
  "npm-install": "npm install",
  "npm-build": "npm run build",
  "pm2-restart": "pm2 restart", 
  "pm2-stop": "pm2 stop",
  "pm2-start": "pm2 start",
  "pm2-delete": "pm2 delete",
  "prisma-generate": "npx prisma generate",
  "prisma-migrate": "npx prisma migrate deploy",
  "prisma-push": "npx prisma db push",
  "git-clone": "git clone",
  "raw": "DIRECT_EXEC" // Changed from "" to a truthy value
};

// Middleware: Admin Only
router.use(authMiddleware, adminMiddleware);

// Resolve and validate path to prevent breakout
const resolvePath = (reqPath) => {
  const absolutePath = path.resolve(ROOT_DIR, reqPath || ".");
  if (!absolutePath.startsWith(ROOT_DIR)) {
    throw new Error("Access Denied: Path outside of project root.");
  }
  return absolutePath;
};

// GET /api/admin/server/files?path=...
router.get("/files", async (req, res, next) => {
  try {
    const targetPath = resolvePath(req.query.path);
    const entries = await fs.readdir(targetPath, { withFileTypes: true });
    
    const files = await Promise.all(entries.map(async (entry) => {
      const entryPath = path.join(targetPath, entry.name);
      const relativePath = path.relative(ROOT_DIR, entryPath);
      const stats = await fs.stat(entryPath);
      
      return {
        name: entry.name,
        path: relativePath,
        isDir: entry.isDirectory(),
        size: stats.size,
        modifiedAt: stats.mtime,
        hasPackageJson: entry.isDirectory() ? await checkPackageJson(entryPath) : false
      };
    }));

    res.json({ message: "Files fetched", data: files });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/server/file?path=...
router.get("/file", async (req, res, next) => {
  try {
    const targetPath = resolvePath(req.query.path);
    const stats = await fs.stat(targetPath);
    
    if (stats.isDirectory()) {
      return res.status(400).json({ error: "Cannot read a directory as a file." });
    }

    const content = await fs.readFile(targetPath, "utf-8");
    res.json({ message: "File read", data: content });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/server/file/save
router.post("/file/save", async (req, res, next) => {
  try {
    const { path, content } = req.body;
    const targetPath = resolvePath(path);
    await fs.writeFile(targetPath, content, "utf-8");
    res.json({ message: "File saved successfully" });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/server/file/move
router.post("/file/move", async (req, res, next) => {
  try {
    const { oldPath, newPath } = req.body;
    const targetOld = resolvePath(oldPath);
    const targetNew = resolvePath(newPath);
    await fs.move(targetOld, targetNew, { overwrite: false });
    res.json({ message: "Item moved successfully" });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/admin/server/file
router.delete("/file", async (req, res, next) => {
  try {
    const { path } = req.query;
    const targetPath = resolvePath(path);
    const stats = await fs.stat(targetPath);
    
    if (stats.isDirectory()) {
      await fs.remove(targetPath); // Use fs-extra's remove for directories
    } else {
      await fs.unlink(targetPath);
    }
    
    res.json({ message: "Item deleted successfully" });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/server/health
router.get("/health", async (req, res, next) => {
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const uptime = os.uptime();
    const loadAvg = os.loadavg(); // [1m, 5m, 15m]

    // Disk space using df
    exec("df -h / | tail -1", (error, stdout) => {
      let diskInfo = { total: "0", used: "0", available: "0", percent: "0%" };
      if (!error && stdout) {
        const parts = stdout.trim().split(/\s+/);
        if (parts.length >= 5) {
          diskInfo = {
            total: parts[1],
            used: parts[2],
            available: parts[3],
            percent: parts[4]
          };
        }
      }

      res.json({
        message: "System health fetched",
        data: {
          cpu: {
            load: loadAvg[0].toFixed(2),
            cores: os.cpus().length
          },
          memory: {
            total: (totalMem / 1024 / 1024).toFixed(0),
            used: (usedMem / 1024 / 1024).toFixed(0),
            free: (freeMem / 1024 / 1024).toFixed(0),
            percent: ((usedMem / totalMem) * 100).toFixed(1)
          },
          disk: diskInfo,
          uptime: (uptime / 3600).toFixed(1) // hours
        }
      });
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/server/pm2
router.get("/pm2", async (req, res, next) => {
  try {
    exec("pm2 jlist", (error, stdout, stderr) => {
      if (error) {
        // PM2 not found or failed, return empty to avoid crash
        return res.json({ message: "PM2 metrics unavailable", data: [] });
      }
      try {
        const processes = JSON.parse(stdout);
        res.json({ message: "PM2 list fetched", data: processes });
      } catch (e) {
        res.json({ message: "Parsing failed", data: [] });
      }
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/server/execute
router.post("/execute", async (req, res, next) => {
  try {
    const { action, id, customPath } = req.body;
    const workingDir = resolvePath(customPath);
    
    if (!ALLOWED_COMMANDS[action]) {
      return res.status(400).json({ error: "Command not allowed." });
    }

    let command = ALLOWED_COMMANDS[action];
    
    if (action === "raw") {
      if (process.env.ENABLE_RAW_SERVER_SHELL !== "true") {
        return res.status(403).json({ error: "Raw shell execution is disabled. Set ENABLE_RAW_SERVER_SHELL=true to enable." });
      }
      if (!req.body.command) return res.status(400).json({ error: "Command string is required for raw execution." });
      command = req.body.command;
    } else if (action === "git-clone") {
      if (!req.body.url) return res.status(400).json({ error: "Git URL is required." });
      if (!/^[a-zA-Z0-9._:/@-]+$/.test(req.body.url)) {
        return res.status(400).json({ error: "Invalid Git URL format." });
      }
      command = `git clone ${req.body.url}`;
    } else if (action.startsWith("pm2-")) {
      if (id === undefined) return res.status(400).json({ error: "Process ID/Name is required." });
      if (!/^[a-zA-Z0-9._-]+$/.test(String(id))) {
        return res.status(400).json({ error: "Invalid PM2 process identifier." });
      }
      command = `${command} ${id}`;
    }

    exec(command, { cwd: workingDir }, (error, stdout, stderr) => {
      res.json({
        message: "Command executed",
        data: {
          exitCode: error ? error.code : 0,
          stdout,
          stderr
        }
      });
    });
  } catch (err) {
    next(err);
  }
});

// Helper: Check if folder contains package.json
async function checkPackageJson(dirPath) {
  try {
    await fs.access(path.join(dirPath, "package.json"));
    return true;
  } catch {
    return false;
  }
}

module.exports = router;
