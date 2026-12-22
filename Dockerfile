# Official nginx (gets security updates first), running without root (uid 101) on port 8080
FROM nginx:1.30-alpine
RUN apk upgrade --no-cache \
 && sed -i -E 's/listen( +)(\[::\]:)?80;/listen\1\28080;/' /etc/nginx/conf.d/default.conf \
 && sed -i -E -e '/^user /d' -e 's#^pid .*#pid /tmp/nginx.pid;#' \
      -e 's#^http \{#http {\n    client_body_temp_path /tmp/client_temp;\n    proxy_temp_path /tmp/proxy_temp;\n    fastcgi_temp_path /tmp/fastcgi_temp;\n    uwsgi_temp_path /tmp/uwsgi_temp;\n    scgi_temp_path /tmp/scgi_temp;#' /etc/nginx/nginx.conf \
 && nginx -t && rm -f /tmp/nginx.pid
USER 101
EXPOSE 8080
COPY --chown=101:101 . /usr/share/nginx/html
