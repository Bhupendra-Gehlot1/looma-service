// PM2 process config — matches the org pattern (see web-bankstack-unified).
module.exports = {
  apps: [
    {
      name: 'looma-service',
      script: './dist/server.js',
      node_args: '--no-deprecation',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
