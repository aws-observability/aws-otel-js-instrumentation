# Use an official Node.js runtime as the base image
FROM node:20-alpine

# Set the working directory inside the container
WORKDIR /serviceevents-express

# The ADOT tarball and the CloudWatch plugin for OpenTelemetry tarball (ADOT depends on it), both
# packed from this repository into dist/
ARG DISTRO
ARG PLUGIN

# Copy the relevant files
COPY ./dist/${DISTRO} ./dist/${PLUGIN} /serviceevents-express/
COPY ./contract-tests/images/applications/serviceevents-express /serviceevents-express
# Install dependencies
RUN npm install
RUN npm install ./${PLUGIN} ./${DISTRO}

# Expose the port the app runs on
EXPOSE 8080

# Run the app with nodejs auto instrumentation
CMD ["node", "--require", "@aws/aws-distro-opentelemetry-node-autoinstrumentation/register", "app.js"]
