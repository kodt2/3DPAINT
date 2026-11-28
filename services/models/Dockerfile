FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src

COPY ["ThreePaint.Models.csproj", "./"]
RUN dotnet restore "ThreePaint.Models.csproj"

COPY . .
RUN dotnet build "ThreePaint.Models.csproj" -c Release -o /app/build

FROM build AS publish
RUN dotnet publish "ThreePaint.Models.csproj" -c Release -o /app/publish /p:UseAppHost=false

FROM mcr.microsoft.com/dotnet/aspnet:10.0 AS final
WORKDIR /app
EXPOSE 8080
EXPOSE 8081

COPY --from=publish /app/publish .
ENTRYPOINT ["dotnet", "ThreePaint.Models.dll"]