# Home Assistant app image: the published lumo-box image for this version plus
# the app glue (bash, setpriv). BUILD_VERSION is provided by the Supervisor
# from config.yaml's version, so the app always runs the matching released
# image (a multi-arch index: amd64 and arm64).
ARG BUILD_VERSION=latest
FROM ghcr.io/banter240/lumo-box:${BUILD_VERSION}

USER root
RUN apk add --no-cache bash setpriv

COPY deployment-locks.json /app/deployment-locks.json
COPY locks.mjs /app/ha-addon/locks.mjs
COPY config-gen.mjs /app/ha-addon/config-gen.mjs
COPY ingress.mjs /app/ha-addon/ingress.mjs
COPY run.sh /usr/local/bin/lumo-addon-run.sh
RUN chmod +x /usr/local/bin/lumo-addon-run.sh

ENTRYPOINT ["bash", "/usr/local/bin/lumo-addon-run.sh"]
