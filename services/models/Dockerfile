FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src

# The build context is the repository root (infra/compose.yml): the Models
# service references the shared event contracts
# (contracts/dotnet/ThreePaint.Contracts.csproj, AGENTS.md §3), which live
# outside the service directory.
COPY ["services/models/ThreePaint.Models.csproj", "services/models/"]
COPY ["contracts/dotnet/ThreePaint.Contracts.csproj", "contracts/dotnet/"]
RUN dotnet restore "services/models/ThreePaint.Models.csproj"

COPY ["contracts/", "contracts/"]
COPY ["services/models/", "services/models/"]
RUN dotnet build "services/models/ThreePaint.Models.csproj" -c Release -o /app/build

FROM build AS publish
RUN dotnet publish "services/models/ThreePaint.Models.csproj" -c Release -o /app/publish /p:UseAppHost=false

FROM mcr.microsoft.com/dotnet/aspnet:10.0 AS final
WORKDIR /app
EXPOSE 8080
EXPOSE 8081

COPY --from=publish /app/publish .
ENTRYPOINT ["dotnet", "ThreePaint.Models.dll"]
