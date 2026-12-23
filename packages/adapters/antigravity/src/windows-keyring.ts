// go-keyring uses generic credentials named service:account with raw UTF-8 blobs.
// Only the pipe carries credential data; the PowerShell command is constant.
export const windowsKeyringScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class AntigravityKeyring {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct Credential {
    public uint Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int BlobSize;
    public IntPtr Blob;
    public uint Persist, AttributeCount;
    public IntPtr Attributes, TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr result);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref Credential credential, uint flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDelete(string target, uint type, uint flags);
  [DllImport("advapi32.dll")]
  private static extern void CredFree(IntPtr credential);

  public static int Run(string action, string service, string account) {
    const uint Generic = 1, LocalMachine = 2;
    string target = service + ":" + account;
    if (action == "read") {
      IntPtr result;
      if (!CredRead(target, Generic, 0, out result)) return Marshal.GetLastWin32Error();
      try {
        var item = (Credential)Marshal.PtrToStructure(result, typeof(Credential));
        var bytes = new byte[item.BlobSize];
        Marshal.Copy(item.Blob, bytes, 0, bytes.Length);
        Console.Write(Convert.ToBase64String(bytes));
        return 0;
      } finally { CredFree(result); }
    }
    if (action == "delete") return CredDelete(target, Generic, 0) ? 0 : Marshal.GetLastWin32Error();
    if (action != "write") throw new ArgumentException();
    var data = Convert.FromBase64String(Console.ReadLine());
    var handle = GCHandle.Alloc(data, GCHandleType.Pinned);
    try {
      var item = new Credential {
        Type = Generic, Persist = LocalMachine, TargetName = target, UserName = account,
        BlobSize = data.Length, Blob = handle.AddrOfPinnedObject()
      };
      return CredWrite(ref item, 0) ? 0 : Marshal.GetLastWin32Error();
    } finally { handle.Free(); }
  }
}
'@
exit [AntigravityKeyring]::Run([Console]::ReadLine(), [Console]::ReadLine(), [Console]::ReadLine())
`;
