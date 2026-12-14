// Calls GitHub; if a token is rejected (401), tries the server token, then no token (public repos)
export const githubFetch = async (url, options) => {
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
