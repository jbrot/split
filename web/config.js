// Deployment config. For local development the dev server handles api/scan.
// When hosting on S3, set scanEndpoint to the scan Lambda's URL.
window.SPLIT_CONFIG = {
  scanEndpoint: "api/scan",
};
