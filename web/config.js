// Deployment config. deploy.sh replaces this file in the hosted copy.
//   scanEndpoint:   where receipts are sent. Locally, the dev server's api/scan.
//   googleClientId: when set, scanning asks for Google sign-in. Empty locally.
window.SPLIT_CONFIG = {
  scanEndpoint: "api/scan",
  googleClientId: "",
};
