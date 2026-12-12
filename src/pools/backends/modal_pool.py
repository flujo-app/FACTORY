"""Helper for the FACTORY pools Modal backend (modal-functions.mjs). Prints one JSON line.

  observe --app A --function F            live runners, backlog and running inputs
  scale   --app A --function F --min N [--max M] [--buffer B] [--scaledown S]
  call    --app A --function F --kwargs '{"x": 1}'   (used by tests and the live proof)

Runs with the Python that has the `modal` client (for example the one behind the `modal` CLI).
"""
import argparse
import json
import re
import sys

NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')


def main():
    import modal

    p = argparse.ArgumentParser()
    p.add_argument('cmd', choices=['observe', 'scale', 'call'])
    p.add_argument('--app', required=True)
    p.add_argument('--function', required=True)
    p.add_argument('--environment', default=None)
    p.add_argument('--min', type=int)
    p.add_argument('--max', type=int)
    p.add_argument('--buffer', type=int)
    p.add_argument('--scaledown', type=int)
    p.add_argument('--kwargs', default='{}')
    a = p.parse_args()
    for value in (a.app, a.function):
        if not NAME.fullmatch(value):
            raise SystemExit(f'bad name: {value!r}')
    fn = modal.Function.from_name(a.app, a.function, environment_name=a.environment)
    if a.cmd == 'observe':
        s = fn.get_current_stats()
        out = {'runners': s.num_total_runners, 'backlog': s.backlog, 'runningInputs': s.num_running_inputs,
               'headroom': s.input_headroom}
    elif a.cmd == 'scale':
        settings = {k: v for k, v in {'min_containers': a.min, 'max_containers': a.max, 'buffer_containers': a.buffer,
                                      'scaledown_window': a.scaledown}.items() if v is not None}
        result = fn.update_autoscaler(**settings)
        out = {'applied': settings, 'settings': {k: getattr(result, k, None) for k in
                                                 ('min_containers', 'max_containers', 'buffer_containers',
                                                  'scaledown_window')}}
    else:
        out = {'result': fn.remote(**json.loads(a.kwargs))}
    sys.stdout.write(json.dumps(out) + '\n')


if __name__ == '__main__':
    main()
