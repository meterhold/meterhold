using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Xml.Linq;
using MeterHold.Sdk;
using Xunit;

namespace MeterHold.Sdk.Tests;

public sealed class PackageMetadataGuardTests
{
    [Fact]
    public void MeterHoldSdkCsproj_HasZeroThirdPartyPackageReferences()
    {
        var csprojPath = LocateFileUpward("src", "MeterHold.Sdk", "MeterHold.Sdk.csproj");
        var doc = XDocument.Load(csprojPath);
        var packageRefs = doc.Descendants().Where(e => e.Name.LocalName == "PackageReference").ToList();
        Assert.Empty(packageRefs);
    }

    [Fact]
    public void MeterHoldSdkAssembly_PublicApiSurfaceIsCleanAndZeroMutableFields()
    {
        var assembly = typeof(MeterHoldClient).Assembly;
        var exportedTypes = assembly.GetExportedTypes();
        Assert.NotEmpty(exportedTypes);

        foreach (var type in exportedTypes)
        {
            Assert.Equal("MeterHold.Sdk", type.Namespace);

            var mutablePublicFields = type
                .GetFields(BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly)
                .Where(f => !f.IsInitOnly && !f.IsLiteral && !f.IsSpecialName)
                .ToList();
            Assert.Empty(mutablePublicFields);
        }

        // Verify zero non-System assembly references in MeterHold.Sdk
        var thirdPartyRefs = assembly.GetReferencedAssemblies()
            .Where(a => a.Name is not null &&
                        !a.Name.Equals("System.Runtime", StringComparison.Ordinal) &&
                        !a.Name.StartsWith("System.", StringComparison.Ordinal) &&
                        !a.Name.Equals("netstandard", StringComparison.Ordinal))
            .ToList();
        Assert.Empty(thirdPartyRefs);
    }

    private static string LocateFileUpward(params string[] relativeParts)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(new[] { dir.FullName }.Concat(relativeParts).ToArray());
            if (File.Exists(candidate))
            {
                return candidate;
            }

            dir = dir.Parent;
        }

        throw new FileNotFoundException($"Could not locate {Path.Combine(relativeParts)} above {AppContext.BaseDirectory}.");
    }
}
