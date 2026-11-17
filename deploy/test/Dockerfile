# A Linux machine with systemd and no desktop, for trying the install steps of docs/install.md in a container.
#   docker build -t office-linux deploy/test
#   docker run -d --name office-a --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
#     --tmpfs /run --tmpfs /run/lock -p 4700:4700 office-linux
FROM node:22-bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends systemd systemd-sysv git ca-certificates sudo procps curl \
 && rm -rf /var/lib/apt/lists/* \
 && systemctl mask getty.target console-getty.service systemd-logind.service
STOPSIGNAL SIGRTMIN+3
CMD ["/lib/systemd/systemd"]
