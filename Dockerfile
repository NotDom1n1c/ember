# Non-root nginx (uid 101) serving the site on port 8080
FROM nginxinc/nginx-unprivileged:1.30-alpine
# take the security fixes that are newer than the base image, then drop root again
USER root
RUN apk upgrade --no-cache
USER 101
COPY --chown=101:101 . /usr/share/nginx/html
