"""Read new step lists and subagent activity linked to this agy turn."""
import json
import re
from collections import deque
from pathlib import Path
from threading import Event, Thread
from uuid import UUID


LOGS = Path.home() / '.gemini/antigravity-cli/brain'
CREATED = re.compile(r'\ACreated At: [^\n]+\nCompleted At: [^\n]+\nCreated the following subagent:\s*')


def argument(call, key):
    # The transcript stores each argument as a JSON-encoded string.
    value = call.get('args', {}).get(key, '')
    if isinstance(value, str) and value.startswith('"'):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return ''
    return value if isinstance(value, str) else ''


class Log:
    def __init__(self, cid, parent=None):
        self.cid = cid
        self.parent = parent
        self.path = LOGS / cid / '.system_generated/logs/transcript.jsonl'
        self.offset = 0
        self.calls = deque()
        self.verified = parent is None
        self.finished = False

    def rows(self):
        try:
            if self.path.stat().st_size <= self.offset:
                return
            with self.path.open('rb') as log:
                log.seek(self.offset)
                for line in log:
                    if not line.endswith(b'\n'):
                        break  # Read a partial record again after the next append.
                    self.offset += len(line)
                    yield json.loads(line)
        except FileNotFoundError:
            return  # agy creates the log after it announces the child.


class AgentWatch:
    def __init__(self, cid, emit):
        root = Log(cid)
        if root.path.exists():
            root.offset = root.path.stat().st_size
        self.logs = {cid: root}
        self.emit = emit
        self.stop = Event()
        self.worker = None

    def start(self):
        if not self.worker:
            self.worker = Thread(target=self.follow, daemon=True)
            self.worker.start()

    def close(self):
        if self.worker:
            self.stop.set()
            self.worker.join()

    def follow(self):
        try:
            while True:
                # Process new descendants in this pass too, including on the final drain.
                final = self.stop.is_set()
                pending = deque(self.logs.values())
                while pending:
                    log = pending.popleft()
                    if log.finished:
                        continue
                    for row in log.rows():
                        self.update(log, row, pending)
                        if log.finished:
                            break
                if final:
                    return
                self.stop.wait(0.4)
        except (OSError, ValueError) as error:
            self.emit('agentWarning', text=f'Cannot follow agy activity: {error}')

    def update(self, log, row, pending):
        kind = row['type']
        text = row.get('content', '')
        if not log.verified:
            # A tool can print arbitrary JSON. Require the child's own link back to its parent.
            sender = re.search(r'\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=', text)
            if kind != 'SYSTEM_MESSAGE' or not sender or sender[1] != log.parent.cid:
                log.finished = True
                return
            log.verified = True
            task = text[sender.end():].removesuffix('\n</SYSTEM_MESSAGE>').strip()
            self.emit('agentStart', id=log.cid, role=log.role, task=task, agent=log.agent)
            return

        if kind == 'PLANNER_RESPONSE':
            calls = row.get('tool_calls', [])
            log.calls.clear()
            tools = []
            for index, call in enumerate(calls):
                name = call['name']
                key = f"{row['step_index']}-{index}"
                log.calls.append((key, call))
                # agy also reports plans as update_steps rather than ACP plan events.
                if not log.parent and name == 'update_steps':
                    try:
                        steps = json.loads(argument(call, 'steps'))
                    except ValueError:
                        continue
                    if isinstance(steps, list):
                        self.emit('plan', steps=[
                            {'title': step['title'], 'status': step.get('status', 'pending')}
                            for step in steps if isinstance(step, dict) and isinstance(step.get('title'), str)
                        ])
                if log.parent:
                    tools.append({'id': key, 'name': name, 'path': argument(call, 'Path')})
                    if name == 'send_message' and argument(call, 'Recipient') == log.parent.cid:
                        text = '\n'.join(filter(None, [text, argument(call, 'Message')]))
            if log.parent:
                self.emit('agentStep', id=log.cid, model=row.get('model'), text=text, tools=tools,
                          input=row.get('input_tokens', 0), output=row.get('output_tokens', 0),
                          cache=row.get('cache_read_tokens', 0))
                if not calls:
                    log.finished = True
                    self.emit('agentEnd', id=log.cid, status=row['status'])
        elif kind == 'GENERIC' and log.calls:
            key, call = log.calls.popleft()
            if log.parent:
                self.emit('agentTool', id=log.cid, toolId=key, name=call['name'], status=row['status'])
            if call['name'] != 'invoke_subagent':
                return
            match = CREATED.match(text)
            if not match:
                return
            descriptor, _ = json.JSONDecoder().raw_decode(text, match.end())
            cid = str(UUID(descriptor['conversationId']))
            if cid not in self.logs:
                child = Log(cid, log)
                child.role = argument(call, 'Role') or 'Neon worker'
                child.agent = argument(call, 'TypeName') or 'subagent'
                self.logs[cid] = child
                pending.append(child)
        elif log.parent and kind == 'ERROR':
            log.finished = True
            self.emit('agentEnd', id=log.cid, status='ERROR')
