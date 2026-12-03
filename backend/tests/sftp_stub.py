"""Tiny SFTP server on 127.0.0.1 for tests (password and key sign-in, one folder as root)."""
import os
import socket
import threading
import time
from pathlib import Path

import paramiko
from paramiko import SFTP_OK, SFTPAttributes, SFTPHandle, SFTPServer, SFTPServerInterface
from paramiko.sftp import SFTP_NO_SUCH_FILE


class _Handle(SFTPHandle):
    def stat(self):
        return SFTPAttributes.from_stat(os.fstat(self.readfile.fileno()))


class _Fs(SFTPServerInterface):
    root: Path

    def _real(self, path: str) -> Path:
        return self.root / self.canonicalize(path).lstrip("/")

    def list_folder(self, path):
        p = self._real(path)
        if not p.is_dir():
            return SFTP_NO_SUCH_FILE
        out = []
        for f in p.iterdir():
            attr = SFTPAttributes.from_stat(f.stat())
            attr.filename = f.name
            out.append(attr)
        return out

    def stat(self, path):
        p = self._real(path)
        return SFTPAttributes.from_stat(p.stat()) if p.exists() else SFTP_NO_SUCH_FILE

    lstat = stat

    def open(self, path, flags, attr):
        p = self._real(path)
        mode = "wb" if flags & os.O_WRONLY or flags & os.O_RDWR else "rb"
        f = p.open(mode)
        h = _Handle(flags)
        h.readfile = h.writefile = f
        return h

    def mkdir(self, path, attr):
        self._real(path).mkdir()
        return SFTP_OK

    def remove(self, path):
        self._real(path).unlink()
        return SFTP_OK

    def rmdir(self, path):
        self._real(path).rmdir()
        return SFTP_OK

    def rename(self, old, new):
        self._real(old).replace(self._real(new))
        return SFTP_OK

    posix_rename = rename


class _Auth(paramiko.ServerInterface):
    def __init__(self, user, password, key):
        self.user, self.password, self.key = user, password, key
        self.commands: list[str] = []

    def check_auth_password(self, username, password):
        ok = self.password and username == self.user and password == self.password
        return paramiko.AUTH_SUCCESSFUL if ok else paramiko.AUTH_FAILED

    def check_auth_publickey(self, username, key):
        ok = self.key and username == self.user and key.get_base64() == self.key.get_base64()
        return paramiko.AUTH_SUCCESSFUL if ok else paramiko.AUTH_FAILED

    def get_allowed_auths(self, username):
        return "password,publickey"

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED if kind == "session" else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_exec_request(self, channel, command):
        """Fake shell: 'echo X' prints X, 'exit N' fails with N, 'sleep' hangs, anything else prints 'ran: ...'."""
        cmd = command.decode()
        self.commands.append(cmd)

        def answer():
            time.sleep(0.05)  # let the exec request be acknowledged before replying
            if cmd.startswith("sleep"):
                return
            code, text = 0, f"ran: {cmd}\n"
            if cmd.startswith("echo "):
                text = cmd[5:] + "\n"
            elif cmd.startswith("exit "):
                code, text = int(cmd[5:]), "failing\n"
            channel.sendall(text.encode())
            channel.send_exit_status(code)
            channel.close()

        threading.Thread(target=answer, daemon=True).start()
        return True


class SftpStub:
    def __init__(self, root: Path, user="backup", password=None, client_key=None, host_key=None):
        self.root, self.host_key = root, host_key or paramiko.RSAKey.generate(2048)
        self.fs = type("Fs", (_Fs,), {"root": root})
        self.auth = _Auth(user, password, client_key)
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(5)
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            t = paramiko.Transport(conn)
            t.add_server_key(self.host_key)
            t.set_subsystem_handler("sftp", SFTPServer, self.fs)
            t.start_server(server=self.auth)

    def close(self):
        self.sock.close()
