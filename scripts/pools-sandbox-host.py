"""Throwaway SSH + Docker host on Modal, standing in for a rented server in the pools live proof.

  start --app gs-pools-ssh-x --host-key FILE --authorized-key FILE.pub   -> {"id", "host", "port"}
  stop  --id SANDBOX_ID

Docker runs inside the sandbox without its own firewall rules (--iptables=false, --bridge=none), so
containers use --network none or host. sshd accepts only the given key; the host key is the one
the caller generated, so the caller can check it strictly.
"""
import argparse
import json
import re
import sys
import time

DIND = 'docker.io/library/docker@sha256:4dda1d83098d4c558ba4699e172b396c85b8c1f93e2f7bd8ad58ab266d902b34'  # 29-dind
START = r'''set -e
apk add --no-cache openssh-server >/dev/null
sed -i 's/^root:[^:]*:/root:*:/' /etc/shadow
mkdir -p /root/.ssh && chmod 700 /root/.ssh
printf '%s\n' "$AUTHORIZED_KEY" > /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys
printf '%s\n' "$HOST_KEY_B64" | base64 -d > /etc/ssh/gs_host_key && chmod 600 /etc/ssh/gs_host_key
(dockerd --iptables=false --ip6tables=false --bridge=none > /var/log/dockerd.log 2>&1 &)
/usr/sbin/sshd -h /etc/ssh/gs_host_key -o PasswordAuthentication=no -o PermitRootLogin=prohibit-password
for i in $(seq 60); do docker info >/dev/null 2>&1 && echo READY && exit 0; sleep 1; done
echo NOT-READY; tail -20 /var/log/dockerd.log; exit 1
'''


def main():
    import base64
    import modal

    p = argparse.ArgumentParser()
    p.add_argument('cmd', choices=['start', 'stop'])
    p.add_argument('--app')
    p.add_argument('--host-key')
    p.add_argument('--authorized-key')
    p.add_argument('--id')
    p.add_argument('--timeout', type=int, default=1800)
    a = p.parse_args()
    if a.cmd == 'stop':
        modal.Sandbox.from_id(a.id).terminate()
        print(json.dumps({'stopped': a.id}))
        return
    if not re.fullmatch(r'gs-[a-z0-9-]{3,50}', a.app or ''):
        raise SystemExit('The app must be a throwaway gs-... app.')
    app = modal.App.lookup(a.app, create_if_missing=True)
    image = modal.Image.from_registry(DIND).entrypoint([])
    env = {'AUTHORIZED_KEY': open(a.authorized_key).read().strip(),
           'HOST_KEY_B64': base64.b64encode(open(a.host_key, 'rb').read()).decode()}
    sb = modal.Sandbox.create('sleep', str(a.timeout), app=app, image=image, timeout=a.timeout, cpu=2, memory=2048,
                              unencrypted_ports=[22], experimental_options={'enable_docker': True},
                              secrets=[modal.Secret.from_dict(env)])
    began = time.monotonic()
    proc = sb.exec('sh', '-c', START)
    out = proc.stdout.read()
    proc.wait()
    if 'READY' not in out:
        sb.terminate()
        raise SystemExit('host did not come up: ' + out[-800:] + proc.stderr.read()[-800:])
    tunnel = sb.tunnels()[22]
    print(json.dumps({'id': sb.object_id, 'host': tunnel.unencrypted_host, 'port': tunnel.unencrypted_port,
                      'readyS': round(time.monotonic() - began, 1)}))


if __name__ == '__main__':
    sys.exit(main())
