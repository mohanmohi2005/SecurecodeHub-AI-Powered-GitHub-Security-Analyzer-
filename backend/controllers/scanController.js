import Repository from '../models/Repository.js';
import ScanHistory from '../models/ScanHistory.js';
import Vulnerability from '../models/Vulnerability.js';
import User from '../models/User.js';
import mongoose from 'mongoose';

// Helper to extract owner and repo name from GitHub URL
const parseGitHubUrl = (urlStr) => {
  try {
    const cleanUrl = urlStr.trim();
    if (cleanUrl.startsWith('git@')) {
      const parts = cleanUrl.split(':');
      if (parts.length >= 2) {
        const path = parts[1].replace(/\.git$/, '');
        const pathParts = path.split('/');
        return { owner: pathParts[0], repo: pathParts[1] };
      }
    }
    const url = new URL(cleanUrl.startsWith('http') ? cleanUrl : `https://${cleanUrl}`);
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const owner = parts[0];
      const repo = parts[1].replace(/\.git$/, '');
      return { owner, repo };
    }
  } catch (e) {
    console.error('Error parsing GitHub URL:', e);
  }
  return null;
};

// Calls GitHub; if a token is rejected (401), tries the server token, then no token (public repos)
const githubFetch = async (url, options) => {
  let response = await fetch(url, options);
  if (response.status !== 401 || !options.headers.Authorization) return response;
  console.warn('GitHub rejected the access token (401). Trying a fallback...');
  const { Authorization, ...headers } = options.headers;
  const serverAuth = process.env.GITHUB_TOKEN ? `Bearer ${process.env.GITHUB_TOKEN}` : null;
  if (serverAuth && serverAuth !== Authorization) {
    response = await fetch(url, { ...options, headers: { ...headers, Authorization: serverAuth } });
    if (response.status !== 401) return response;
  }
  return fetch(url, { ...options, headers });
};

// Start a new scan (simulated or real Gemini analysis)
export const startScan = async (req, res) => {
  const { repositoryId } = req.body;
  const userId = req.user.id; // always the signed-in user, never a value from the client

  if (!repositoryId) {
    return res.status(400).json({ message: 'Repository ID and User ID are required.' });
  }

  // Create scan history entry
  const scanHistory = new ScanHistory({
    userId,
    repositoryId,
    status: 'running',
    filesScanned: 0,
    vulnerabilitiesFound: 0
  });

  await scanHistory.save();

  try {
    const userDoc = await User.findById(userId).select('+githubAccessToken');
    const userGithubToken = userDoc ? userDoc.githubAccessToken : null;

    const repository = await Repository.findById(repositoryId);
    if (!repository || String(repository.userId) !== String(userId)) {
      scanHistory.status = 'failed';
      await scanHistory.save();
      return res.status(404).json({ message: 'Repository not found' });
    }

    const gitInfo = parseGitHubUrl(repository.repositoryUrl);
    let branch = repository.branch || 'main';

    let filesList = [];
    let fetchedFromGitHub = false;
    let githubStatus = null; // GitHub's error code, if the file list request failed

    if (gitInfo) {
      const { owner, repo } = gitInfo;
      // Try to fetch file list using GitHub API
      try {
        const githubToken = userGithubToken || process.env.GITHUB_TOKEN;
        const headers = {
          'User-Agent': 'SecureCodeHub-Analyzer'
        };
        if (githubToken) {
          headers['Authorization'] = `Bearer ${githubToken}`;
        }

        let treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`;
        console.log(`Fetching git tree from: ${treeUrl}`);
        let response = await githubFetch(treeUrl, { headers });

        if (response.status === 404) {
          console.log(`Branch ${branch} not found. Attempting to fetch default branch...`);
          const repoInfoResponse = await githubFetch(`https://api.github.com/repos/${owner}/${repo}`, { headers });
          if (repoInfoResponse.ok) {
            const repoInfo = await repoInfoResponse.json();
            const defaultBranch = repoInfo.default_branch;
            console.log(`Found default branch: ${defaultBranch}. Fetching tree for ${defaultBranch}...`);
            treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/${defaultBranch}?recursive=1`;
            response = await githubFetch(treeUrl, { headers });
            repository.branch = defaultBranch;
            branch = defaultBranch;
          }
        }

        if (response.ok) {
          const data = await response.json();
          if (data && data.tree) {
            // Filter for source code files, ignore large directories
            filesList = data.tree.filter(item => {
              if (item.type !== 'blob') return false;
              const path = item.path.toLowerCase();
              if (path.includes('node_modules/') || path.includes('.git/') || path.includes('dist/') || path.includes('build/') || path.includes('package-lock.json') || path.includes('/vendor/') || path.includes('.min.')) {
                return false;
              }
              return /\.(js|jsx|ts|tsx|py|java|go|php|rb|c|cpp)$/i.test(item.path);
            });
            fetchedFromGitHub = true;
          }
        } else if (response.status === 403) {
          const rateLimitRemaining = response.headers.get('x-ratelimit-remaining');
          if (rateLimitRemaining === '0') {
            throw new Error('GitHub API rate limit exceeded. Please try again later.');
          } else {
             throw new Error('GitHub API access forbidden. Ensure the repository is public.');
          }
        } else {
          githubStatus = response.status;
          console.warn(`GitHub API tree request failed with status: ${response.status}`);
        }
      } catch (err) {
        console.error('Failed to query GitHub tree API:', err);
        throw err; // Re-throw to prevent falling back to generic mock data
      }
    }

    const apiKey = process.env.GEMINI_API_KEY;
    const isGeminiConfigured = apiKey && apiKey !== 'your_gemini_api_key_here';

    let findings = [];
    let filesScannedCount = 0;
    let notice = null; // shown to the user when no analysis could run
    let attemptedCount = 0; // files we tried to analyze
    let analyzedCount = 0; // files the AI returned a usable answer for
    let failureReason = 'unknown error'; // last reason a file could not be analyzed

    if (fetchedFromGitHub && filesList.length > 0) {
      const { owner, repo } = gitInfo;
      // Pick up to 5 interesting files to scan to avoid rate limits / long delays
      // Prioritize application source files over vendor/asset/config files
      const prioritized = filesList.filter(f => {
        const p = f.path.toLowerCase();
        // Skip vendor libraries, static assets, configs, and test fixtures
        if (p.includes('/vendor/') || p.includes('/assets/') || p.includes('/public/') ||
            p.includes('/dist/') || p.includes('/min/') || p.includes('.min.') ||
            p.includes('/test/') || p.includes('/spec/') || p.includes('__test') ||
            p.includes('gruntfile') || p.includes('gulpfile') || p.includes('webpack.config') ||
            p.includes('jest.config') || p.includes('.eslint') || p.includes('babel.config')) {
          return false;
        }
        return true;
      });
      // Use prioritized files if available, otherwise fall back to all files
      const candidates = prioritized.length > 0 ? prioritized : filesList;
      const filesToScan = candidates.slice(0, 10);
      attemptedCount = filesToScan.length;

      if (isGeminiConfigured) {
        console.log(`Real Gemini scan requested for ${filesToScan.length} files out of ${filesList.length} total source files...`);
        console.log("Files to scan:", filesToScan.map(f => f.path));
        for (const file of filesToScan) {
          try {
            const githubToken = userGithubToken || process.env.GITHUB_TOKEN;
            const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${file.path}?ref=${branch}`;
            const fetchOptions = {
              headers: {
                'Accept': 'application/vnd.github.v3.raw',
                'User-Agent': 'SecureCodeHub-Analyzer'
              }
            };
            if (githubToken) {
              fetchOptions.headers['Authorization'] = `Bearer ${githubToken}`;
            }
            const fileRes = await githubFetch(apiUrl, fetchOptions);
            if (!fileRes.ok) {
              failureReason = `GitHub returned ${fileRes.status} while reading a file`;
              continue;
            }
            const content = await fileRes.text();

            // Send to Gemini
            // The key goes in a header, not the URL, so it cannot end up in logs.
            const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL || 'gemini-3.8-flash'}:generateContent`;
            const prompt = `You are a static code analysis security scanner.
Analyze the following source code file and identify any security vulnerabilities (e.g., SQL Injection, XSS, Hardcoded Credentials/Secrets, Command Injection, Insecure Deserialization, CSRF).

File name: ${file.path}
File content:
${content}

Output your findings as a JSON array of vulnerability objects. Do not include markdown formatting or backticks around the JSON.
Each vulnerability object must strictly have this structure:
{
  "fileName": "${file.path}",
  "lineNumber": <integer, line of the issue>,
  "issue": "<short title, e.g. SQL Injection via String Concatenation>",
  "severity": "<Critical | High | Medium | Low>",
  "severityProbability": <integer 0-100, AI confidence in this severity level>,
  "description": "<detailed description of the vulnerability>",
  "recommendation": "<detailed remediation advice>",
  "vulnerableCode": "<the exact line of vulnerable code>",
  "secureCode": "<how the code should be written securely>",
  "exploitDemo": {
    "input": "<example malicious input, e.g. ' OR 1=1 -->",
    "result": "<what happens if exploited, e.g. returns all users>",
    "reason": "<why this works, e.g. input is concatenated directly into SQL>"
  },
  "owasp": "<OWASP Top 10 category, e.g., A03:2021-Injection>",
  "cwe": "<CWE ID, e.g., CWE-89>",
  "confidence": "<High | Medium | Low>",
  "aiVerified": true
}

If no vulnerabilities are found, return an empty array [].`;

            const geminiRes = await fetch(geminiUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { responseMimeType: 'application/json' }
              })
            });

            if (geminiRes.ok) {
              const resData = await geminiRes.json();
              const textOutput = resData.candidates?.[0]?.content?.parts?.[0]?.text;
              console.log(`Gemini response for ${file.path}: ${textOutput ? textOutput.substring(0, 200) + '...' : '(empty)'}`);
              if (textOutput) {
                // Strip markdown code fences if present
                let cleanJson = textOutput.trim();
                if (cleanJson.startsWith('```')) {
                  cleanJson = cleanJson.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
                }
                try {
                  const parsedFindings = JSON.parse(cleanJson);
                  if (Array.isArray(parsedFindings)) {
                    analyzedCount++;
                    console.log(`Found ${parsedFindings.length} vulnerabilities in ${file.path}`);
                    findings.push(...parsedFindings);
                  } else {
                    failureReason = 'the AI answer was not a list';
                    console.warn(`Gemini returned non-array for ${file.path}:`, typeof parsedFindings);
                  }
                } catch (parseErr) {
                  failureReason = 'the AI answer was not valid JSON';
                  console.error(`JSON parse failed for ${file.path}:`, parseErr.message);
                  console.error('Raw Gemini output:', textOutput.substring(0, 500));
                }
              } else {
                failureReason = 'the AI returned an empty answer';
                console.warn(`Gemini returned empty text for ${file.path}`);
              }
            } else {
              failureReason = `Gemini API returned ${geminiRes.status}`;
              const errBody = await geminiRes.text().catch(() => '');
              console.error(`Gemini API call failed for ${file.path} with status: ${geminiRes.status}`, errBody.substring(0, 300));
            }
          } catch (fileErr) {
            failureReason = fileErr.message;
            console.error(`Error scanning file ${file.path} with Gemini:`, fileErr);
          }
        }
      } else {
        notice = 'No AI key is configured on the server, so no security analysis was run. No findings are reported.';
        console.log(notice);
      }
    } else {
      if (!gitInfo) {
        notice = 'The repository URL is not a valid GitHub URL, so no security analysis was run.';
      } else if (fetchedFromGitHub) {
        notice = 'No supported source files were found in this repository, so no security analysis was run.';
      } else {
        notice = `The repository could not be read from GitHub (error ${githubStatus}), so no security analysis was run.`;
      }
      console.log(notice);
    }

    console.log('Total findings from all files: ' + findings.length);

    // Never report a clean result (score 100) when nothing was actually analyzed
    if (analyzedCount === 0) {
      scanHistory.status = 'failed';
      await scanHistory.save();
      return res.status(502).json({
        message: notice || `Scan failed: no files could be analyzed (${failureReason}).`
      });
    }
    filesScannedCount = analyzedCount;
    if (analyzedCount < attemptedCount) {
      notice = `Only ${analyzedCount} of ${attemptedCount} files could be analyzed (${failureReason}). Results are incomplete.`;
    }
    // Save findings to Vulnerability collection
    const vulnerabilityDocs = findings.map(f => ({
      repositoryId,
      fileName: f.fileName,
      lineNumber: f.lineNumber || 1,
      issue: f.issue,
      severity: f.severity || 'Medium',
      severityProbability: f.severityProbability || 85,
      description: f.description || '',
      recommendation: f.recommendation || '',
      vulnerableCode: f.vulnerableCode || '',
      secureCode: f.secureCode || '',
      exploitDemo: {
        input: f.exploitDemo?.input || '',
        result: f.exploitDemo?.result || '',
        reason: f.exploitDemo?.reason || ''
      },
      owasp: f.owasp || '',
      cwe: f.cwe || '',
      confidence: f.confidence || 'Medium',
      aiVerified: f.aiVerified || false
    }));

    if (vulnerabilityDocs.length > 0) {
      await Vulnerability.insertMany(vulnerabilityDocs);
    }

    // Update repository security score
    // Logic: deduct 15 for Critical, 10 for High, 5 for Medium, 2 for Low (minimum score 0)
    let scoreDeduction = 0;
    vulnerabilityDocs.forEach(v => {
      if (v.severity === 'Critical') scoreDeduction += 20;
      else if (v.severity === 'High') scoreDeduction += 10;
      else if (v.severity === 'Medium') scoreDeduction += 5;
      else if (v.severity === 'Low') scoreDeduction += 2;
    });
    repository.securityScore = Math.max(0, 100 - scoreDeduction);
    repository.language = detectPrimaryLanguage(filesList);
    await repository.save();

    // Update scan history
    scanHistory.status = 'complete';
    scanHistory.filesScanned = filesScannedCount;
    scanHistory.vulnerabilitiesFound = vulnerabilityDocs.length;
    await scanHistory.save();

    res.status(200).json({
      scanHistory,
      vulnerabilities: vulnerabilityDocs,
      notice
    });

  } catch (error) {
    console.error('Scan error:', error);
    scanHistory.status = 'failed';
    await scanHistory.save();
    res.status(500).json({ message: 'Scan failed.', error: error.message });
  }
};

// Get scan results
export const getScanResults = async (req, res) => {
  try {
    const repo = await Repository.findById(req.params.repositoryId);
    if (!repo || String(repo.userId) !== req.user.id) {
      return res.status(404).json({ message: 'Repository not found' });
    }
    const vulnerabilities = await Vulnerability.find({ repositoryId: req.params.repositoryId });
    res.status(200).json(vulnerabilities);
  } catch (error) {
    console.error('Error fetching scan results:', error);
    res.status(500).json({ message: 'Failed to fetch scan results.', error: error.message });
  }
};

// Get scan history for user
export const getScanHistory = async (req, res) => {
  try {
    if (req.params.userId !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not allowed.' });
    }
    const history = await ScanHistory.find({ userId: req.params.userId })
      .populate('repositoryId')
      .sort({ scanDate: -1 });
    res.status(200).json(history);
  } catch (error) {
    console.error('Error fetching scan history:', error);
    res.status(500).json({ message: 'Failed to fetch scan history.', error: error.message });
  }
};

// Delete a scan history entry
export const deleteScanHistory = async (req, res) => {
  try {
    const { id } = req.params;
    const history = await ScanHistory.findById(id);
    if (!history) {
      return res.status(404).json({ message: 'Scan history not found.' });
    }
    if (String(history.userId) !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not allowed.' });
    }
    // Delete all vulnerabilities associated with this repository scan
    await Vulnerability.deleteMany({ repositoryId: history.repositoryId });
    await Repository.findByIdAndDelete(history.repositoryId);
    await ScanHistory.findByIdAndDelete(id);

    res.status(200).json({ message: 'Scan history and repository deleted successfully.' });
  } catch (error) {
    console.error('Error deleting scan history:', error);
    res.status(500).json({ message: 'Failed to delete scan history.', error: error.message });
  }
};

// Detect primary language based on file list
const detectPrimaryLanguage = (files) => {
  if (!files || files.length === 0) return 'JavaScript';
  const counts = {};
  files.forEach(f => {
    const ext = f.path.split('.').pop().toLowerCase();
    counts[ext] = (counts[ext] || 0) + 1;
  });
  let topExt = 'js';
  let max = 0;
  for (const ext in counts) {
    if (counts[ext] > max) {
      max = counts[ext];
      topExt = ext;
    }
  }
  const mapping = {
    js: 'JavaScript',
    jsx: 'JavaScript',
    ts: 'TypeScript',
    tsx: 'TypeScript',
    py: 'Python',
    java: 'Java',
    go: 'Go',
    php: 'PHP',
    rb: 'Ruby',
    c: 'C',
    cpp: 'C++'
  };
  return mapping[topExt] || 'JavaScript';
};

// Rule-based mock vulnerabilities based on actual file paths found in repository
// Get security scan stats for dashboard
export const getScanStats = async (req, res) => {
  try {
    const { userId } = req.params;
    if (userId !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not allowed.' });
    }

    // Count repositories
    const totalRepos = await Repository.countDocuments({ userId });

    // Aggregate Scan History metrics
    const historyStats = await ScanHistory.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(userId) } },
      {
        $group: {
          _id: null,
          totalFiles: { $sum: '$filesScanned' },
          totalVulnerabilities: { $sum: '$vulnerabilitiesFound' }
        }
      }
    ]);

    // Calculate average security score
    const repos = await Repository.find({ userId });
    let avgScore = 100;
    if (repos.length > 0) {
      const sumScore = repos.reduce((acc, curr) => acc + (curr.securityScore || 0), 0);
      avgScore = Math.round(sumScore / repos.length);
    }

    const totalFiles = historyStats[0]?.totalFiles || 0;
    const totalVulnerabilities = historyStats[0]?.totalVulnerabilities || 0;

    res.status(200).json({
      totalRepos,
      totalFiles,
      avgScore,
      totalVulnerabilities
    });
  } catch (error) {
    console.error('Error fetching scan stats:', error);
    res.status(500).json({ message: 'Failed to fetch scan stats.', error: error.message });
  }
};
