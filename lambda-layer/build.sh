#!/bin/bash

set -x

SOURCEDIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"
echo "Source directory: ${SOURCEDIR}"

# Navigate to the root project directory
cd "${SOURCEDIR}/.."

# Install dependencies and compile all projects in the repository
echo "Installing dependencies and compiling projects..."
rm -rf node_modules
rm -rf ./aws-distro-opentelemetry-node-autoinstrumentation/build
rm -rf ./aws-distro-opentelemetry-node-autoinstrumentation/node_modules
npm install
npm run compile || exit

# Build aws distro tar file
cd aws-distro-opentelemetry-node-autoinstrumentation || exit
rm aws-aws-distro-opentelemetry-node-autoinstrumentation-*.tgz
npm pack || exit

# Build the CloudWatch plugin tar file. ADOT depends on it, and the layer must carry this repository's
# version rather than one resolved from the npm registry. A fixed file name keeps the layer's
# package.json independent of the plugin version.
cd ../cloudwatch-plugin-otel || exit
rm -f aws-cloudwatch-plugin-otel*.tgz
npm pack || exit
mv aws-cloudwatch-plugin-otel-*.tgz aws-cloudwatch-plugin-otel.tgz || exit

# Install Lambda Layer Build Tool
cd ${SOURCEDIR}/packages || exit
rm -rf build
rm -rf node_modules
npm install || exit

# Build Lambda SDK layer
cd ${SOURCEDIR}/packages/layer || exit
rm -rf build
rm -rf node_modules
rm -r package-lock.json
npm install || exit

# Build sample apps
cd ${SOURCEDIR}/sample-apps/aws-sdk || exit
rm -rf build
rm -rf node_modules
npm install || exit
